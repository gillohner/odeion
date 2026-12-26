// Saved service searches keep a visible, reusable source choice for owners and listeners.
// Real assets with isolated API fixtures; no credentials or network egress.
//   node tools/ui-search-scopes.js [repo] [screenshots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = process.argv[3] && path.resolve(process.argv[3]);
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const sources = ['tidal', 'qobuz', 'spotify', 'deezer'].map((id, i) => ({
  id, name: ['TIDAL', 'Qobuz', 'Spotify', 'Deezer'][i], enabled: true, status: 'signed in', features: ['search'],
}));
const wait = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };
// The app with no node (phone mode) searches its services only: no Library, no Pubky
const PHONE_INFO = { mode: 'phone', capabilities: ['search', 'items', 'sources'], name: 'This phone', api: 'v1', offline: false,
  library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 }, zones: 0, outputs: 0 };
// (phone: 'songs' for a phone with its own songs, which it searches as Library)
async function fixture(browser, width, role, delayedSources = false, phone = false) {
  const services = sources.map(s => ({ ...s }));
  const run = await fx.create(browser, width, { role, token: `fixture-${role}`, mobile: width < 600, fixtures: { '/sources': { body: services }, ...(phone ? { '/info': { body: PHONE_INFO } } : {}) } });
  run.services = services;
  run.requests = [];
  run.tags = wait(); run.sources = wait();
  if (!delayedSources) run.sources.release();
  await run.context.route(url => url.pathname === '/v1/search/tags', async route => {
    await run.tags.promise;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ mine: [], others: ['fixture-arrived'] }) });
  });
  await run.context.route(url => url.pathname === '/v1/sources', async route => {
    // Let the shared fixture record the request too, including any forbidden listener read.
    await run.sources.promise;
    await route.fallback();
  });
  await run.context.route(url => url.pathname === '/v1/search', async route => {
    const request = route.request(), url = new URL(request.url());
    const q = url.searchParams.get('q'), scope = url.searchParams.get('in');
    run.requests.push({ q, scope, token: request.headers().authorization });
    // The real endpoint routes #tags to Library and Pubky, even with a service in the URL.
    // (phone mode: its own services for Everywhere, and none for a scope it doesn't offer, as
    // pm-offline's sources_for)
    const answers = phone ? (scope === 'everywhere' ? ['tidal'] : sources.some(x => x.id === scope) || (scope === 'library' && phone === 'songs') ? [scope] : [])
      : q.startsWith('#') ? ['library', 'pubky'] : [scope === 'everywhere' ? 'library' : scope];
    await route.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': answers.join(',') },
      body: answers.map(source => JSON.stringify({ source, status: 'ok', hits: q === 'Nomatch' ? [] : [{ kind: 'song', id: 'lib-1', title: q, subtitle: 'Fixture artist', keys: ['track:1'], track_id: 1 }], counts: [], ms: 1 })).join('\n') + '\n' });
  });
  return run;
}
async function settled(page, scope) {
  await page.waitForFunction(scope => window.pmLastSearch?.scope === scope, scope);
  await page.locator('#sresults .srow').first().waitFor();
}
async function selected(page, scope) {
  assert.equal(await page.locator(`#scopechips .on[data-scope-in="${scope}"]`).count(), 1, 'the saved service has a selected source control');
  const bounds = await page.locator(`#scopechips [data-scope-in="${scope}"]`).evaluate(button => {
    const row = button.parentElement.getBoundingClientRect(), b = button.getBoundingClientRect();
    return { left: b.left, right: b.right, min: Math.max(0, row.left), max: Math.min(innerWidth, row.right) };
  });
  assert.ok(bounds.left >= bounds.min - 1 && bounds.right <= bounds.max + 1, `selected source is fully visible: ${JSON.stringify(bounds)}`);
  await fx.cleanCopy(page);
}
const requestScopes = run => run.requests.map(r => r.scope);
async function scrollLeftByHand(page) {
  await page.locator('#scopechips').hover();
  await page.evaluate(() => {
    window.scopeWheeled = false;
    document.querySelector('#scopechips').addEventListener('wheel', () => { window.scopeWheeled = true; }, { once: true });
  });
  await page.mouse.wheel(-1000, 0);
  // At a width where the row already fits, scrollLeft is zero before the wheel reaches it.
  // Wait for the real input event before letting delayed source discovery answer.
  await page.waitForFunction(() => window.scopeWheeled && document.querySelector('#scopechips').scrollLeft === 0);
}
const noOwnerReads = run => {
  // (/favourites and /playlists answer a listener with their own bookmarks and collections, from
  // their homeserver: the page may read those)
  if (run.state.role === 'listener') assert.deepEqual(run.state.hits.filter(r => ['/sources', '/play-order'].includes(r.v)), [], 'listeners never read owner metadata');
  assert.ok(run.requests.every(r => r.token === `Bearer ${run.state.token}`), 'searches keep the current caller token');
  assert.deepEqual(run.state.errors, []);
};

(async () => {
  const browser = await chromium.launch();
  let failures = 0;
  const check = async (name, fn) => {
    try { await fn(); console.log('PASS ' + name); }
    catch (error) { failures++; console.error('FAIL ' + name + ': ' + error.message); }
  };
  try {
    for (const width of [1280, 1024, 768, 360, 412]) for (const role of ['owner', 'listener']) for (const colorScheme of ['light', 'dark']) {
      await check(`${width} ${role} ${colorScheme}: direct/reload, source reselect, keyboard focus and manual scroll`, async () => {
        const run = await fixture(browser, width, role), { page, context } = run;
        const scope = role === 'owner' ? 'spotify' : 'tidal';
        try {
          await page.emulateMedia({ colorScheme });
          await fx.go(page, `/search?q=Review&in=${scope}`);
          await settled(page, scope);
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${process.env.SHOT_PREFIX || 'after'}-scope-${width}-${role}-${colorScheme}.png`) });
          await selected(page, scope);
          assert.deepEqual(requestScopes(run), [scope], 'the direct link starts only its service');
          assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BODY', 'revealing the source does not take focus');
          await page.reload();
          await settled(page, scope);
          await selected(page, scope);
          assert.deepEqual(requestScopes(run), [scope, scope], 'reload keeps its source');
          await page.locator('[data-scope-in="library"]').click();
          await settled(page, 'library');
          assert.equal(await page.locator(`[data-scope-in="${scope}"]`).count(), 1, 'the restored service remains an option after changing source');
          await page.locator(`[data-scope-in="${scope}"]`).focus();
          await page.keyboard.press('Enter');
          await selected(page, scope);
          assert.equal(await page.evaluate(() => document.activeElement.dataset.scopeIn), scope, 'source activation keeps keyboard focus');
          assert.deepEqual(requestScopes(run), [scope, scope, 'library'], 'reselecting the service reuses its results');

          // A later result redraw must retain the same button, including native activation
          // between keydown and keyup, and must not undo a person's scroll away from it.
          await page.evaluate(() => { window.keptScopeButton = document.activeElement; });
          if (width < 600) await scrollLeftByHand(page);
          const scroll = await page.locator('#scopechips').evaluate(row => row.scrollLeft);
          run.tags.release();
          await page.locator('[data-stag="fixture-arrived"]').waitFor();
          assert.equal(await page.evaluate(() => document.activeElement === window.keptScopeButton && window.keptScopeButton.isConnected), true, 'late results keep the actual focused button');
          assert.equal(await page.locator('#scopechips').evaluate(row => row.scrollLeft), scroll, 'late results preserve manual horizontal scrolling');
          await fx.cleanCopy(page);
          noOwnerReads(run);
        } finally { run.tags.release(); run.sources.release(); await context.close(); }
      });
    }
    for (const width of [360, 412, 768]) for (const manual of [false, true]) {
      await check(`${width}: delayed sources ${manual ? 'respect manual scrolling' : 'keep the selected source visible'} without taking search focus`, async () => {
        const run = await fixture(browser, width, 'owner', true), { page, context } = run;
        try {
          await fx.go(page, '/search?q=Delayed&in=spotify');
          await settled(page, 'spotify');
          await selected(page, 'spotify');
          await page.focus('#search');
          if (manual) await scrollLeftByHand(page);
          run.sources.release();
          await page.locator('[data-scope-in="deezer"]').waitFor();
          if (manual) assert.equal(await page.locator('#scopechips').evaluate(row => row.scrollLeft), 0, 'source discovery does not undo manual scrolling');
          else await selected(page, 'spotify');
          assert.equal(await page.evaluate(() => document.activeElement.id), 'search', 'source discovery preserves focus elsewhere');
          noOwnerReads(run);
        } finally { run.tags.release(); run.sources.release(); await context.close(); }
      });
    }
    for (const width of [360, 412, 1280]) {
      await check(`${width}: listener tag searches retain their requested service on direct/reload and reselect`, async () => {
        const run = await fixture(browser, width, 'listener'), { page, context } = run;
        try {
          await fx.go(page, '/search?q=%23jazz&in=tidal');
          await settled(page, 'tidal'); await selected(page, 'tidal');
          await page.reload();
          await settled(page, 'tidal'); await selected(page, 'tidal');
          await page.locator('[data-scope-in="library"]').click();
          await settled(page, 'library');
          await page.locator('[data-scope-in="tidal"]').click();
          await selected(page, 'tidal');
          assert.deepEqual(requestScopes(run), ['tidal', 'tidal', 'library']);
          noOwnerReads(run);
        } finally { run.tags.release(); run.sources.release(); await context.close(); }
      });
      await check(`${width}: source discovery reorders saved choices around the focused button`, async () => {
        const run = await fixture(browser, width, 'owner', true), { page, context } = run;
        try {
          await fx.go(page, '/search?q=Review&in=spotify');
          await settled(page, 'spotify');
          // A restored browser-history entry supplies another saved scope before discovery.
          await page.evaluate(() => {
            const state = { v: 'search', arg: { q: 'Review', in: 'tidal' }, depth: 1 };
            history.pushState(state, '', '/search?q=Review&in=tidal');
            dispatchEvent(new PopStateEvent('popstate', { state }));
          });
          await settled(page, 'tidal');
          await page.locator('[data-scope-in="tidal"]').focus();
          await page.evaluate(() => { window.keptScopeButton = document.activeElement; });
          run.sources.release();
          await page.locator('[data-scope-in="deezer"]').waitFor();
          assert.deepEqual(await page.locator('#scopechips button').evaluateAll(bs => bs.map(b => b.dataset.scopeIn)), ['everywhere', 'library', 'pubky', 'tidal', 'qobuz', 'spotify', 'deezer']);
          assert.equal(await page.evaluate(() => document.activeElement === window.keptScopeButton), true, 'reordering never detaches the focused button');
          noOwnerReads(run);
        } finally { run.tags.release(); run.sources.release(); await context.close(); }
      });
    }
    for (const width of [360, 412]) {
      for (const manual of [false, true]) {
        await check(`${width}: Tab to a restored service ${manual ? 'then scroll away' : 'keeps focus visible'} during source discovery`, async () => {
          const run = await fixture(browser, width, 'owner', true), { page, context } = run;
          try {
            await fx.go(page, '/search?q=Review&in=spotify');
            await settled(page, 'spotify');
            await page.focus('#search');
            for (let tabs = 0; tabs < 12 && await page.evaluate(() => document.activeElement.dataset.scopeIn !== 'spotify'); tabs++) await page.keyboard.press('Tab');
            assert.equal(await page.evaluate(() => document.activeElement.dataset.scopeIn), 'spotify', 'Tab reaches the restored service');
            await selected(page, 'spotify');
            await page.evaluate(() => { window.keptScopeButton = document.activeElement; });
            if (manual) await scrollLeftByHand(page);
            run.sources.release();
            await page.locator('[data-scope-in="deezer"]').waitFor();
            assert.equal(await page.evaluate(() => document.activeElement === window.keptScopeButton && window.keptScopeButton.isConnected), true, 'discovery retains the actual focused button');
            if (manual) assert.equal(await page.locator('#scopechips').evaluate(row => row.scrollLeft), 0, 'discovery respects scrolling away from the focused service');
            else await selected(page, 'spotify');
            noOwnerReads(run);
          } finally { run.tags.release(); run.sources.release(); await context.close(); }
        });
      }
      await check(`${width}: Tab into the source row keeps the focused choice visible when sources arrive`, async () => {
        const run = await fixture(browser, width, 'owner', true), { page, context } = run;
        try {
          await fx.go(page, '/search?q=Review&in=spotify');
          await settled(page, 'spotify');
          await page.focus('#search');
          for (let tabs = 0; tabs < 6 && await page.evaluate(() => document.activeElement.dataset.scopeIn !== 'everywhere'); tabs++) await page.keyboard.press('Tab');
          assert.equal(await page.evaluate(() => document.activeElement.dataset.scopeIn), 'everywhere', 'Tab enters the row at Everywhere');
          run.sources.release();
          await page.locator('[data-scope-in="deezer"]').waitFor();
          const focus = await page.evaluate(() => {
            const b = document.activeElement, r = b.getBoundingClientRect();
            return { scope: b.dataset.scopeIn, visible: r.left >= 0 && r.right <= innerWidth };
          });
          assert.deepEqual(focus, { scope: 'everywhere', visible: true }, 'discovery keeps the focused choice on screen');
          noOwnerReads(run);
        } finally { run.tags.release(); run.sources.release(); await context.close(); }
      });
    }
    await check('switching a service off keeps it out of previously saved search choices', async () => {
      const run = await fixture(browser, 1280, 'owner'), { page, context } = run;
      await context.route(url => url.pathname === '/v1/sources/tidal/enabled', route => {
        run.services[0].enabled = JSON.parse(route.request().postData()).enabled;
        return route.fulfill({ contentType: 'application/json', body: '{}' });
      });
      try {
        await fx.go(page, '/search?q=Review&in=tidal');
        await settled(page, 'tidal'); await selected(page, 'tidal');
        await page.locator('.nav-item[data-view="settings"]').click();
        await page.locator('#settab-services').click();
        await page.locator('#servicesbox details[data-svc="tidal"] summary').click();
        await page.locator('[data-src-on="tidal"]').uncheck();
        await page.locator('.toast').filter({ hasText: 'is off' }).waitFor();
        await page.locator('[data-src-on="tidal"]:not(:checked)').waitFor();
        await page.goBack();
        await page.locator('#scopechips').waitFor();
        assert.equal(await page.locator('[data-scope-in="tidal"]').count(), 0, 'a cached scope cannot reintroduce an explicitly disabled service');
        noOwnerReads(run);
      } finally { run.tags.release(); run.sources.release(); await context.close(); }
    });
    // A search link naming Pubky or your library, opened in the app with no node (which offers
    // neither): no chip for them, so none stays pressed for a source that can't search here
    for (const width of [1280, 1024, 768]) for (const scope of ['pubky', 'library']) {
      await check(`${width} phone mode: in=${scope} shows no ${scope} chip`, async () => {
        const run = await fixture(browser, width, 'owner', false, true), { page, context } = run;
        try {
          await fx.go(page, `/search?q=Review&in=${scope}`);
          await page.waitForFunction(scope => window.pmLastSearch?.scope === scope, scope);
          await page.locator('#scopechips [data-scope-in="tidal"]').waitFor();
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${process.env.SHOT_PREFIX || 'after'}-phone-mode-in-${scope}-${width}.png`) });
          const chips = await page.locator('#scopechips button').evaluateAll(bs => bs.map(b => b.dataset.scopeIn));
          assert.deepEqual(chips, ['everywhere', 'tidal', 'qobuz', 'spotify', 'deezer'], `chips: ${chips}`);
          const why = (await page.locator('#sresults').innerText()).replace(/\s+/g, ' ');
          const name = scope === 'pubky' ? 'Pubky' : 'Library';
          assert.ok(why.includes(`${name} isn’t searched here. Try Everywhere.`) && !why.includes(`Nothing on ${name}`), `empty text says why: ${why}`);
          assert.deepEqual(await page.locator('#scopechips button[aria-pressed="true"]').count(), 0, 'no chip is pressed');
          // Everywhere is one press away and searches the phone's services
          await page.locator('[data-scope-in="everywhere"]').click();
          await settled(page, 'everywhere');
          await selected(page, 'everywhere');
          assert.deepEqual(await page.locator('#scopechips button').evaluateAll(bs => bs.map(b => b.dataset.scopeIn)), chips, 'the chip does not come back after another choice');
          assert.deepEqual(run.state.errors, []);
        } finally { run.tags.release(); run.sources.release(); await context.close(); }
      });
    }
    // A new search typed there searches Everywhere (before: it stayed in that source, with no chip
    // pressed and "...isn't searched here" for every search typed); so after a service its sources
    // don't list (in=youtube). 360: where the Android app runs
    for (const width of [1024, 360]) for (const scope of ['pubky', 'library', 'youtube']) {
      await check(`${width} phone mode: a search typed after in=${scope} searches Everywhere`, async () => {
        const run = await fixture(browser, width, 'owner', false, true), { page, context } = run;
        try {
          await fx.go(page, `/search?q=Review&in=${scope}`);
          await page.waitForFunction(scope => window.pmLastSearch?.scope === scope, scope);
          // (its sources read: until then a named service counts as listed)
          await page.locator('#scopechips [data-scope-in="tidal"]').waitFor();
          await page.locator('#search').fill('Another');
          await page.locator('#search').press('Enter');
          await page.waitForFunction(() => window.pmLastSearch?.q === 'Another');
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${process.env.SHOT_PREFIX || 'after'}-phone-mode-typed-after-in-${scope}-${width}.png`) });
          await settled(page, 'everywhere');
          await selected(page, 'everywhere');
          assert.ok([null, 'everywhere'].includes(new URL(page.url()).searchParams.get('in')), `the address names no source: ${page.url()}`);
          assert.deepEqual(run.requests.filter(r => r.q === 'Another').map(r => r.scope), ['everywhere'], `the typed search went Everywhere: ${JSON.stringify(run.requests)}`);
          assert.equal(await page.locator('#sresults').innerText().then(t => t.includes('isn’t searched here')), false, 'no "isn’t searched here" for the typed search');
          assert.deepEqual(run.state.errors, []);
        } finally { run.tags.release(); run.sources.release(); await context.close(); }
      });
    }
    // A phone with its own songs searches them as Library: its chip stays pressed, and an empty
    // answer says only that nothing matched there; a new search typed there stays in Library
    await check('1024 phone mode with songs: in=library keeps its chip', async () => {
      const run = await fixture(browser, 1024, 'owner', false, 'songs'), { page, context } = run;
      try {
        await fx.go(page, '/search?q=Nomatch&in=library');
        await page.waitForFunction(() => window.pmLastSearch?.scope === 'library');
        await page.locator('#scopechips [data-scope-in="tidal"]').waitFor();
        await selected(page, 'library');
        const why = (await page.locator('#sresults').innerText()).replace(/\s+/g, ' ');
        assert.ok(why.includes('Nothing on Library. Try Everywhere.') && !why.includes('isn’t searched here'), `empty text: ${why}`);
        await page.locator('#search').fill('Another');
        await page.locator('#search').press('Enter');
        await page.waitForFunction(() => window.pmLastSearch?.q === 'Another');
        await settled(page, 'library');
        await selected(page, 'library');
        assert.deepEqual(run.requests.filter(r => r.q === 'Another').map(r => r.scope), ['library'], `the typed search stayed in Library: ${JSON.stringify(run.requests)}`);
      } finally { run.tags.release(); run.sources.release(); await context.close(); }
    });
    // One its sources list stays where it is (a search typed after in=tidal searches TIDAL)
    for (const width of [1024, 360]) {
      await check(`${width} phone mode: a search typed after in=tidal stays in TIDAL`, async () => {
        const run = await fixture(browser, width, 'owner', false, true), { page, context } = run;
        try {
          await fx.go(page, '/search?q=Review&in=tidal');
          await settled(page, 'tidal');
          await page.locator('#scopechips [data-scope-in="qobuz"]').waitFor();
          await page.locator('#search').fill('Another');
          await page.locator('#search').press('Enter');
          await page.waitForFunction(() => window.pmLastSearch?.q === 'Another');
          await settled(page, 'tidal');
          await selected(page, 'tidal');
          assert.deepEqual(run.requests.filter(r => r.q === 'Another').map(r => r.scope), ['tidal'], `the typed search stayed in TIDAL: ${JSON.stringify(run.requests)}`);
          assert.deepEqual(run.state.errors, []);
        } finally { run.tags.release(); run.sources.release(); await context.close(); }
      });
    }
    // Before the phone's sources answer (or when that read fails) nothing says TIDAL isn't searched
    // here: a link's in=tidal says "Nothing on TIDAL", and a search typed meanwhile stays in TIDAL;
    // once they answer its chip is pressed. A link's in=youtube (no service the app can have: only
    // TIDAL and Qobuz) shows no YouTube chip meanwhile, so none comes and goes; it says YouTube isn't
    // searched here, and a search typed meanwhile goes Everywhere
    for (const width of [1024, 360]) for (const how of ['pending', 'fails', 'youtube', 'youtube-fails']) {
      const yt = how.startsWith('youtube'), fails = how.endsWith('fails');
      const scope = yt ? 'youtube' : 'tidal', name = yt ? 'YouTube' : 'TIDAL';
      await check(`${width} phone mode: in=${scope} ${fails ? 'when its sources can’t be read' : 'before its sources answer'}`, async () => {
        const run = await fixture(browser, width, 'owner', true, true), { page, context } = run;
        try {
          const failed = [], typed = [];
          if (fails) await context.route(url => url.pathname === '/v1/sources', route => { failed.push(1); return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"fixture: unavailable"}' }); });
          // (the phone's search skips TIDAL here, as for a service signed out)
          await context.route(url => url.pathname === '/v1/search', route => { typed.push(new URL(route.request().url()).searchParams.get('in')); return route.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': '' }, body: '' }); });
          await fx.go(page, `/search?q=Nomatch&in=${scope}`);
          await page.waitForFunction(scope => window.pmLastSearch?.scope === scope, scope);
          for (let i = 0; fails && !failed.length && i < 50; i++) await page.waitForTimeout(100);
          await page.locator('#scopechips [data-scope-in="everywhere"]').waitFor();
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${process.env.SHOT_PREFIX || 'after'}-phone-mode-in-${scope}-sources-${how}-${width}.png`) });
          assert.deepEqual(await page.locator('#scopechips button').evaluateAll(bs => bs.map(b => b.dataset.scopeIn)), ['everywhere'], 'only Everywhere until the sources are read');
          const why = (await page.locator('#sresults').innerText()).replace(/\s+/g, ' ');
          if (yt) assert.ok(why.includes('YouTube isn’t searched here. Try Everywhere.') && !why.includes('Nothing on YouTube'), `empty text says why: ${why}`);
          else assert.ok(why.includes(`Nothing on ${name}. Try Everywhere.`) && !why.includes('isn’t searched here'), `empty text: ${why}`);
          await page.locator('#search').fill('Nomatch two');
          await page.locator('#search').press('Enter');
          await page.waitForFunction(() => window.pmLastSearch?.q === 'Nomatch two');
          if (yt) assert.equal(typed.at(-1), 'everywhere', `the typed search went Everywhere: ${typed}`);
          else assert.equal(typed.at(-1), scope, `the typed search stayed in ${name}: ${typed}`);
          run.sources.release();
          if (how === 'pending') { await page.locator('#scopechips [data-scope-in="qobuz"]').waitFor(); await selected(page, 'tidal'); }
          if (how === 'youtube') {
            await page.locator('#scopechips [data-scope-in="qobuz"]').waitFor();
            assert.equal(await page.locator('#scopechips [data-scope-in="youtube"]').count(), 0, 'no YouTube chip once the sources are read');
            await selected(page, 'everywhere');
          }
          if (fails) assert.ok(failed.length > 0, 'the sources read failed');
          assert.deepEqual(run.state.errors, []);
        } finally { run.tags.release(); run.sources.release(); await context.close(); }
      });
    }
    // A service in its sources that isn't set up (no chip) is not searched there either: it says so,
    // and a search typed there searches Everywhere
    await check('1024 phone mode: in=spotify not set up says so and a typed search goes Everywhere', async () => {
      const run = await fixture(browser, 1024, 'owner', false, true), { page, context } = run;
      try {
        run.services.find(x => x.id === 'spotify').status = 'not configured';
        const typed = [];
        await context.route(url => url.pathname === '/v1/search', route => {
          const u = new URL(route.request().url()), scope = u.searchParams.get('in'), q = u.searchParams.get('q'); typed.push(scope);
          const answers = scope === 'everywhere' ? ['tidal'] : [];
          return route.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': answers.join(',') },
            body: answers.map(source => JSON.stringify({ source, status: 'ok', hits: [{ kind: 'song', id: 'lib-1', title: q, subtitle: 'Fixture artist', keys: ['track:1'], track_id: 1 }], counts: [], ms: 1 }) + '\n').join('') });
        });
        await fx.go(page, '/search?q=Nomatch&in=spotify');
        await page.waitForFunction(() => window.pmLastSearch?.scope === 'spotify');
        await page.locator('#scopechips [data-scope-in="tidal"]').waitFor();
        assert.deepEqual(await page.locator('#scopechips button').evaluateAll(bs => bs.map(b => b.dataset.scopeIn)), ['everywhere', 'tidal', 'qobuz', 'deezer'], 'no Spotify chip');
        const why = (await page.locator('#sresults').innerText()).replace(/\s+/g, ' ');
        assert.ok(why.includes('Spotify isn’t searched here. Try Everywhere.'), `empty text: ${why}`);
        await page.locator('#search').fill('Another');
        await page.locator('#search').press('Enter');
        await page.waitForFunction(() => window.pmLastSearch?.q === 'Another');
        await settled(page, 'everywhere');
        await selected(page, 'everywhere');
        assert.equal(typed.at(-1), 'everywhere', `the typed search went Everywhere: ${typed}`);
        assert.deepEqual(run.state.errors, []);
      } finally { run.tags.release(); run.sources.release(); await context.close(); }
    });
    // A link naming a service the phone can't search (in=youtube, not in its sources): no YouTube
    // chip is pressed, and the empty text says it isn't searched here rather than "Nothing on YouTube"
    for (const width of [1280, 1024, 768, 360]) {
      await check(`${width} phone mode: in=youtube shows no youtube chip`, async () => {
        const run = await fixture(browser, width, 'owner', false, true), { page, context } = run;
        try {
          await fx.go(page, '/search?q=Review&in=youtube');
          await page.waitForFunction(() => window.pmLastSearch?.scope === 'youtube');
          await page.locator('#scopechips [data-scope-in="tidal"]').waitFor();
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${process.env.SHOT_PREFIX || 'after'}-phone-mode-in-youtube-${width}.png`) });
          const chips = await page.locator('#scopechips button').evaluateAll(bs => bs.map(b => b.dataset.scopeIn));
          assert.deepEqual(chips, ['everywhere', 'tidal', 'qobuz', 'spotify', 'deezer'], `chips: ${chips}`);
          assert.equal(await page.locator('#scopechips [aria-pressed="true"]').count(), 0, 'no chip is pressed before Everywhere');
          const why = (await page.locator('#sresults').innerText()).replace(/\s+/g, ' ');
          assert.ok(why.includes('YouTube isn’t searched here. Try Everywhere.') && !why.includes('Nothing on YouTube'), `empty text says why: ${why}`);
          await page.locator('[data-scope-in="everywhere"]').click();
          await settled(page, 'everywhere');
          await selected(page, 'everywhere');
          assert.deepEqual(await page.locator('#scopechips button').evaluateAll(bs => bs.map(b => b.dataset.scopeIn)), chips, 'the chip does not come back after another choice');
          assert.deepEqual(run.state.errors, []);
        } finally { run.tags.release(); run.sources.release(); await context.close(); }
      });
    }
    // One the phone's search went to keeps its chip, though its sources don't list it; so does a
    // service in its sources, even one signed out that the search skipped (qobuz), and an empty
    // answer from any says only that nothing matched there
    for (const scope of ['youtube', 'tidal', 'qobuz']) {
      await check(`1024 phone mode: in=${scope} the search went to keeps its chip`, async () => {
        const run = await fixture(browser, 1024, 'owner', false, true), { page, context } = run;
        try {
          if (scope === 'youtube') await context.route(url => url.pathname === '/v1/search', route => route.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': 'youtube' },
            body: JSON.stringify({ source: 'youtube', status: 'ok', hits: [], counts: [], ms: 1 }) + '\n' }));
          if (scope === 'qobuz') {
            run.services.find(x => x.id === 'qobuz').status = 'needs sign-in';
            await context.route(url => url.pathname === '/v1/search', route => route.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': '' }, body: '' }));
          }
          await fx.go(page, `/search?q=Nomatch&in=${scope}`);
          await page.waitForFunction(scope => window.pmLastSearch?.scope === scope, scope);
          await page.locator('#scopechips [data-scope-in="tidal"]').waitFor();
          await selected(page, scope);
          const name = { youtube: 'YouTube', tidal: 'TIDAL', qobuz: 'Qobuz' }[scope];
          const why = (await page.locator('#sresults').innerText()).replace(/\s+/g, ' ');
          assert.ok(why.includes(`Nothing on ${name}. Try Everywhere.`) && !why.includes('isn’t searched here'), `empty text: ${why}`);
        } finally { run.tags.release(); run.sources.release(); await context.close(); }
      });
    }
    // On a node a link naming a service keeps its chip (a listener can't read the owner's sources),
    // even when the node's search didn't go there, and its empty text stays "Nothing on …"
    await check('1280 node: in=youtube keeps its chip', async () => {
      const run = await fixture(browser, 1280, 'owner'), { page, context } = run;
      try {
        await context.route(url => url.pathname === '/v1/search', route => route.fulfill({ contentType: 'application/x-ndjson', headers: { 'x-pm-sources': '' }, body: '' }));
        await fx.go(page, '/search?q=Nomatch&in=youtube');
        await page.waitForFunction(() => window.pmLastSearch?.scope === 'youtube');
        await page.locator('#scopechips [data-scope-in="tidal"]').waitFor();
        await selected(page, 'youtube');
        const why = (await page.locator('#sresults').innerText()).replace(/\s+/g, ' ');
        assert.ok(why.includes('Nothing on YouTube. Try Everywhere.') && !why.includes('isn’t searched here'), `a node keeps its words: ${why}`);
      } finally { run.tags.release(); run.sources.release(); await context.close(); }
    });
    // A node offers both, so a link naming them keeps its chip pressed
    for (const scope of ['pubky', 'library']) {
      await check(`1280 node: in=${scope} keeps its chip`, async () => {
        const run = await fixture(browser, 1280, 'owner'), { page, context } = run;
        try {
          await fx.go(page, `/search?q=Review&in=${scope}`);
          await settled(page, scope);
          await selected(page, scope);
          assert.equal(await page.locator('#sresults').innerText().then(t => t.includes('isn’t searched here')), false, 'a node never says its own source isn’t searched');
        } finally { run.tags.release(); run.sources.release(); await context.close(); }
      });
    }
    // A link's ?in= as someone typed or pasted it (?in=TIDAL, ?in=Everywhere, ?in=Library): the
    // same source as in lower case. Before, it was compared as written: the app with no node said
    // "TIDAL isn’t searched here" and "Everywhere isn’t searched here", and no chip was pressed.
    // The app with no node then names it in lower case in the address (Everywhere: no in= at all);
    // a node keeps the address as it came
    for (const [as, scope, phone] of [['TIDAL', 'tidal', true], ['Everywhere', 'everywhere', true], ['Qobuz', 'qobuz', true], ['TIDAL', 'tidal', false], ['EVERYWHERE', 'everywhere', false], ['Library', 'library', false]]) {
      for (const width of phone ? [1280, 360] : [1280]) {
        await check(`${width} ${phone ? 'phone mode' : 'node'}: in=${as} searches ${scope}`, async () => {
          const run = await fixture(browser, width, 'owner', false, phone), { page, context } = run;
          try {
            await fx.go(page, `/search?q=Review&in=${as}`);
            await settled(page, scope);
            await page.locator('#scopechips [data-scope-in="tidal"]').waitFor();
            await selected(page, scope);
            assert.equal(run.requests.at(-1)?.scope, scope, `the search went to ${scope}: ${JSON.stringify(run.requests)}`);
            const why = (await page.locator('#sresults').innerText()).replace(/\s+/g, ' ');
            assert.ok(!why.includes('isn’t searched here') && !why.includes('Nothing on'), `no "not searched here": ${why}`);
            const inParam = await page.evaluate(() => new URLSearchParams(location.search).get('in'));
            if (phone) assert.equal(inParam, scope === 'everywhere' ? null : scope, `the address names it in lower case: ${inParam}`);
            if (SHOTS && width === 360 && as === 'TIDAL') await page.screenshot({ path: path.join(SHOTS, `${process.env.SHOT_PREFIX || 'after'}-phone-mode-in-TIDAL-${width}.png`) });
            assert.deepEqual(run.state.errors, []);
          } finally { run.tags.release(); run.sources.release(); await context.close(); }
        });
      }
    }
    // Duplicate labels in #stags `others` render once
    await check('1280 node: #stags deduplicates others', async () => {
      const run = await fx.create(browser, 1280, {
        role: 'owner',
        token: 'fixture-owner',
        fixtures: { '/sources': { body: sources.map(s => ({ ...s })) } },
      });
      const { page, context } = run;
      await context.route(url => url.pathname === '/v1/search/tags', route => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ mine: [], others: ['ambient', 'ambient'] }),
      }));
      await context.route(url => url.pathname === '/v1/search', route => route.fulfill({
        contentType: 'application/x-ndjson',
        headers: { 'x-pm-sources': 'library' },
        body: JSON.stringify({ source: 'library', status: 'ok', hits: [{ kind: 'song', id: 'lib-1', title: 'Review', subtitle: 'Fixture artist', keys: ['track:1'], track_id: 1 }], counts: [], ms: 1 }) + '\n',
      }));
      try {
        await fx.go(page, '/search?q=Review&in=everywhere');
        await page.locator('#stags [data-stag="ambient"]').first().waitFor();
        assert.equal(await page.locator('#stags [data-stag="ambient"]').count(), 1, '#stags deduplicates duplicate others');
        assert.deepEqual(run.state.errors, []);
      } finally { await context.close(); }
    });
    // A stale GET /sources landing after a source was switched off cannot overwrite state.sources or
    // bring its scope chip back (Search)
    await check('1280 node: stale GET /sources after svcRankGen bump is ignored on Search', async () => {
      const run = await fx.create(browser, 1280, {
        role: 'owner',
        token: 'fixture-owner',
        fixtures: { '/sources': { body: sources.map(s => ({ ...s })) } },
      });
      const { page, context } = run;
      let holdQuota = 0;
      let holdFresh = false;
      const stale = [];
      const fresh = [];
      let curSources = sources.map(s => ({ ...s }));
      await context.route(url => url.pathname === '/v1/search/tags', route => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ mine: [], others: ['ambient'] }),
      }));
      await context.route(url => url.pathname === '/v1/sources/qobuz/unofficial', route => {
        if (route.request().method() === 'GET') {
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_in: true, enabled: true, quality: 'max', health: { ok: true } }) });
        }
        return route.fulfill({ contentType: 'application/json', body: '{}' });
      });
      await context.route(url => url.pathname === '/v1/sources', async route => {
        const snap = curSources.map(s => ({ ...s }));
        if (holdQuota > 0) {
          holdQuota--;
          await new Promise(res => stale.push(res));
        } else if (holdFresh) {
          await new Promise(res => fresh.push(res));
        }
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(snap) });
      });
      await context.route(url => url.pathname === '/v1/sources/tidal/enabled', route => {
        const on = JSON.parse(route.request().postData()).enabled;
        curSources = curSources.map(s => (s.id === 'tidal' ? { ...s, enabled: on } : s));
        return route.fulfill({ contentType: 'application/json', body: '{}' });
      });
      await context.route(url => url.pathname === '/v1/search', route => route.fulfill({
        contentType: 'application/x-ndjson',
        headers: { 'x-pm-sources': 'library' },
        body: JSON.stringify({ source: 'library', status: 'ok', hits: [{ kind: 'song', id: 'lib-1', title: 'Review', subtitle: 'Fixture artist', keys: ['track:1'], track_id: 1 }], counts: [], ms: 1 }) + '\n',
      }));
      const clearSourcesViaQobuz = async () => {
        await page.locator('.nav-item[data-view="settings"]').click();
        await page.locator('#settab-services').click();
        const qDet = page.locator('#servicesbox details[data-svc="qobuz"]');
        await qDet.waitFor();
        if (!(await qDet.evaluate(el => el.open))) await qDet.locator('summary').click();
        const sw = page.locator('#qbon');
        await sw.waitFor();
        if (await sw.isChecked()) await sw.uncheck(); else await sw.check();
        await page.locator('.toast').filter({ hasText: 'Qobuz full tracks' }).waitFor();
      };
      try {
        // Settle initial load first so connect() has already finished
        await fx.go(page, '/settings/services');
        await clearSourcesViaQobuz();
        holdQuota = 1;
        await page.locator('#search').fill('Review');
        await page.locator('#search').press('Enter');
        await page.locator('#sresults .srow').first().waitFor();
        for (let i = 0; i < 40 && stale.length < 1; i++) await page.waitForTimeout(50);
        assert.ok(stale.length >= 1, `Search /sources request in flight (${stale.length})`);
        await page.locator('.nav-item[data-view="settings"]').click();
        await page.locator('#settab-services').click();
        const tDet1 = page.locator('#servicesbox details[data-svc="tidal"]');
        await tDet1.waitFor();
        if (!(await tDet1.evaluate(el => el.open))) await tDet1.locator('summary').click();
        holdFresh = true;
        await page.locator('[data-src-on="tidal"]').uncheck();
        await page.locator('.toast').filter({ hasText: 'is off' }).waitFor();
        await fx.landed(page, /\/v1\/sources$/, () => { while (stale.length) stale.shift()(); });
        holdFresh = false;
        await page.locator('#search').fill('Again');
        await page.locator('#search').press('Enter');
        await page.locator('#scopechips [data-scope-in="qobuz"]').waitFor();
        assert.equal(await page.locator('[data-scope-in="tidal"]').count(), 0, 'stale Search /sources cannot reintroduce disabled TIDAL');
        // A switch that fails while Search's own read is on its way draws nothing again: Search asks for the list once more,
        // so the services still come
        let putGo; const putHeld = new Promise(res => { putGo = res; });
        await context.route(url => url.pathname === '/v1/sources/tidal/enabled', async route => {
          await putHeld;
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'busy' }) });
        });
        await page.locator('.nav-item[data-view="settings"]').click();
        await page.locator('#settab-services').click();
        const tDet2 = page.locator('#servicesbox details[data-svc="tidal"]');
        await tDet2.waitFor();
        if (!(await tDet2.evaluate(el => el.open))) await tDet2.locator('summary').click();
        await page.locator('[data-src-on="tidal"]').click();
        await clearSourcesViaQobuz();
        holdQuota = 1;
        await page.locator('#search').fill('Third');
        await page.locator('#search').press('Enter');
        await page.locator('#sresults .srow').first().waitFor();
        for (let i = 0; i < 40 && stale.length < 1; i++) await page.waitForTimeout(50);
        assert.ok(stale.length >= 1, `Search /sources in flight beside the switch (${stale.length})`);
        await fx.landed(page, /\/v1\/sources\/tidal\/enabled$/, putGo);
        assert.equal(await page.locator('#scopechips [data-scope-in="qobuz"]').count(), 0, 'the services wait for the list');
        await fx.landed(page, /\/v1\/sources$/, () => { while (stale.length) stale.shift()(); });
        await page.locator('#scopechips [data-scope-in="qobuz"]').waitFor({ timeout: 8000 });
        assert.equal(await page.locator('#scopechips [data-scope-in="tidal"]').count(), 0, 'TIDAL stayed off');
        assert.deepEqual(run.state.errors, []);
      } finally {
        while (stale.length) stale.shift()();
        while (fresh.length) fresh.shift()();
        await context.close();
      }
    });
    // Same stale GET /sources race in phone-mode Home (20-service-library.js drawPhoneHome)
    await check('1280 phone home: stale GET /sources after svcRankGen bump is ignored', async () => {
      const PHONE_HOME_INFO = { ...PHONE_INFO, capabilities: [...PHONE_INFO.capabilities, 'home'] };
      const run = await fx.create(browser, 1280, {
        role: 'owner',
        token: 'fixture-owner',
        fixtures: { '/info': { body: PHONE_HOME_INFO }, '/sources': { body: sources.map(s => ({ ...s })) } },
      });
      const { page, context } = run;
      let holdQuota = 0;
      let holdFresh = false;
      let holdPlayOrder = false;
      const stale = [];
      const fresh = [];
      const poHeld = [];
      let tidalSignedIn = true;
      let curSources = sources.map(s => ({ ...s }));
      await context.route(url => url.pathname === '/v1/play-order', async route => {
        if (holdPlayOrder) await new Promise(res => poHeld.push(res));
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sources: ['qobuz', 'tidal'] }) });
      });
      await context.route(url => url.pathname === '/v1/sources/qobuz/unofficial', route => {
        if (route.request().method() === 'GET') {
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_in: true, enabled: true, quality: 'max', health: { ok: true } }) });
        }
        return route.fulfill({ contentType: 'application/json', body: '{}' });
      });
      await context.route(url => url.pathname === '/v1/sources/tidal/signin', route => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify(tidalSignedIn
          ? { chosen: 'device', in_use: { way: 'device', label: 'Signed in' }, ways: [{ id: 'device', available: true }], details: { status: { signed_in: false }, unofficial: { signed_in: true, enabled: true, session_client: 'device', health: { ok: true, lossy: true, detail: 'AAC only' } } } }
          : { chosen: null, in_use: null, ways: [{ id: 'device', available: true }], details: { status: { signed_in: false }, unofficial: { signed_in: false } } }),
      }));
      await context.route(url => url.pathname === '/v1/sources/tidal/unofficial/login', route => {
        tidalSignedIn = false;
        curSources = curSources.map(s => (s.id === 'tidal' ? { ...s, enabled: false, status: 'not configured' } : s));
        return route.fulfill({ contentType: 'application/json', body: '{}' });
      });
      await context.route(url => url.pathname === '/v1/sources', async route => {
        const snap = curSources.map(s => ({ ...s }));
        if (holdQuota > 0) {
          holdQuota--;
          await new Promise(res => stale.push(res));
        } else if (holdFresh) {
          await new Promise(res => fresh.push(res));
        }
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(snap) });
      });
      await context.route(url => url.pathname === '/v1/search', route => route.fulfill({
        contentType: 'application/x-ndjson',
        headers: { 'x-pm-sources': 'qobuz' },
        body: JSON.stringify({ source: 'qobuz', status: 'ok', hits: [{ kind: 'song', id: 'qobuz-1', title: 'Review', subtitle: 'Fixture artist' }], counts: [], ms: 1 }) + '\n',
      }));
      try {
        await fx.go(page, '/settings/services');
        const qDet = page.locator('#servicesbox details[data-svc="qobuz"]');
        await qDet.waitFor();
        await qDet.locator('summary').click();
        await page.locator('#qbon').uncheck();
        await page.locator('.toast').filter({ hasText: 'Qobuz full tracks are off' }).waitFor();
        holdQuota = 1;
        await page.locator('.nav-item[data-view="home"]').click();
        for (let i = 0; i < 40 && stale.length < 1; i++) await page.waitForTimeout(50);
        assert.ok(stale.length >= 1, `Phone Home /sources request in flight (${stale.length})`);
        await page.locator('.nav-item[data-view="settings"]').click();
        await page.locator('#settab-services').click();
        const tDet = page.locator('#servicesbox details[data-svc="tidal"]');
        await tDet.waitFor();
        await tDet.locator('summary').click();
        holdFresh = true;
        await page.locator('#tfout').click();
        await page.locator('.toast').filter({ hasText: 'Signed out of TIDAL' }).waitFor();
        await fx.landed(page, /\/v1\/sources$/, () => { while (stale.length) stale.shift()(); });
        holdFresh = false;
        holdPlayOrder = true;
        await page.locator('#search').fill('Again');
        await page.locator('#search').press('Enter');
        await page.locator('#scopechips [data-scope-in="qobuz"]').waitFor();
        assert.equal(await page.locator('[data-scope-in="tidal"]').count(), 0, 'stale Phone Home /sources cannot reintroduce signed-out TIDAL');
        // A change that failed while Home's own read is on its way draws nothing again: Home asks for the list once
        // more, and doesn't offer to connect the service that is connected
        holdPlayOrder = false; while (poHeld.length) poHeld.shift()();
        await page.locator('.nav-item[data-view="settings"]').click();
        await page.locator('#settab-services').click();
        const qDet2 = page.locator('#servicesbox details[data-svc="qobuz"]');
        await qDet2.waitFor();
        if (!(await qDet2.evaluate(el => el.open))) await qDet2.locator('summary').click();
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        await page.locator('#qbon').click();
        await page.locator('.toast').filter({ hasText: 'Qobuz full tracks are' }).waitFor();
        let putGo; const putHeld = new Promise(res => { putGo = res; });
        await context.route(url => url.pathname === '/v1/sources/qobuz/unofficial', async route => {
          if (route.request().method() === 'GET') return route.fallback();
          await putHeld;
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'busy' }) });
        });
        const putSent = page.waitForRequest(r => r.method() === 'PUT' && /\/qobuz\/unofficial$/.test(new URL(r.url()).pathname));
        await page.locator('#qbon').click(); await putSent;
        holdQuota = 1;
        await page.locator('.nav-item[data-view="home"]').click();
        for (let i = 0; i < 100 && stale.length < 1; i++) await page.waitForTimeout(50);
        assert.ok(stale.length >= 1, `Phone Home /sources in flight beside the failed change (${stale.length})`);
        await fx.landed(page, /\/qobuz\/unofficial$/, putGo);
        const again = page.waitForResponse(r => new URL(r.url()).pathname === '/v1/sources', { timeout: 8000 }).then(() => page.waitForResponse(r => new URL(r.url()).pathname === '/v1/sources', { timeout: 8000 })).then(() => true, () => false);
        while (stale.length) stale.shift()();
        assert.ok(await again, 'Home asks for the services once more');
        await page.waitForTimeout(300);
        assert.ok(await page.locator('#h-none').isHidden(), 'no Connect your music with Qobuz connected');
        assert.deepEqual(run.state.errors, []);
      } finally {
        while (stale.length) stale.shift()();
        while (fresh.length) fresh.shift()();
        while (poHeld.length) poHeld.shift()();
        await context.close();
      }
    });
    // Same stale GET /sources race in Settings › Music services (21-setup-nav-render.js mountMusicServices)
    await check('1280 owner music services: stale GET /sources after svcRankGen bump is ignored and re-asked', async () => {
      let curSources = sources.map(s => ({ ...s, enabled: true, status: 'not configured' }));
      let holdSources = false;
      const heldSources = [];
      let putGo; let putHeld = new Promise(res => { putGo = res; });
      let holdPut = false;
      let sourcesCalls = 0;
      const run = await fx.create(browser, 1280, {
        role: 'owner',
        token: 'fixture-owner',
        fixtures: {
          '/sources': { body: curSources.map(s => ({ ...s })) },
          '/play-order': { body: { order: ['qobuz', 'tidal'], services: [] } },
        },
      });
      const { page, context } = run;
      await context.route(url => url.pathname === '/v1/sources/qobuz/unofficial', async route => {
        if (route.request().method() === 'PUT') {
          if (holdPut) await Promise.race([putHeld, new Promise(res => setTimeout(res, 10000))]);
          curSources = curSources.map(s => (s.id === 'qobuz' ? { ...s, status: 'signed in · owner' } : s));
          return route.fulfill({ contentType: 'application/json', body: '{}' });
        }
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ signed_in: true, enabled: true, quality: 'max', health: { ok: true } }) });
      });
      await context.route(url => url.pathname === '/v1/sources/tidal/enabled', async route => {
        if (holdPut) await Promise.race([putHeld, new Promise(res => setTimeout(res, 10000))]);
        const on = JSON.parse(route.request().postData()).enabled;
        curSources = curSources.map(s => (s.id === 'tidal' ? { ...s, enabled: on } : s));
        return route.fulfill({ contentType: 'application/json', body: '{}' });
      });
      await context.route(url => url.pathname === '/v1/sources', async route => {
        sourcesCalls++;
        const snap = curSources.map(s => ({ ...s }));
        if (holdSources) {
          holdSources = false;
          await Promise.race([new Promise(res => heldSources.push(res)), new Promise(res => setTimeout(res, 10000))]);
        }
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(snap) });
      });
      try {
        await fx.go(page, '/settings/services');
        const qDet = page.locator('#servicesbox details[data-svc="qobuz"]');
        await qDet.waitFor();
        await qDet.locator('summary').click();
        await page.locator('#qbon').waitFor();
        holdPut = true;
        const putSent = page.waitForRequest(r => r.method() === 'PUT' && /\/qobuz\/unofficial$/.test(new URL(r.url()).pathname));
        await page.locator('#qbon').click();
        await putSent;
        await page.locator('.nav-item[data-view="home"]').click();
        await page.waitForFunction(() => location.pathname === '/');
        holdSources = true;
        const beforeAsk = sourcesCalls;
        await page.locator('.nav-item[data-view="settings"]').click();
        await page.locator('#settab-services').click();
        for (let i = 0; i < 60 && sourcesCalls <= beforeAsk; i++) await page.waitForTimeout(40);
        assert.ok(sourcesCalls > beforeAsk, `Music services GET /sources in flight (${sourcesCalls - beforeAsk})`);
        // Complete PUT -> bumps svcRankGen and nulls state.sources while mountMusicServices GET /sources is in flight
        await fx.landed(page, /\/qobuz\/unofficial$/, putGo);
        while (heldSources.length) heldSources.shift()();
        await page.waitForSelector('#servicesbox #src-qobuz');
        const pill = await page.locator('#src-qobuz .pill').textContent();
        assert.match(pill, /Ready|Signed in|Connected/i, `Music services rendered fresh Qobuz state instead of stale answer (pill="${pill}")`);
        // Also when state.sources is already populated and PUT /sources/tidal/enabled (does not null state.sources) bumps svcRankGen mid-flight
        let put2Go; const put2Held = new Promise(res => { put2Go = res; });
        putHeld = put2Held;
        const tDet = page.locator('#servicesbox details[data-svc="tidal"]');
        if (!(await tDet.evaluate(el => el.open))) await tDet.locator('summary').click();
        const tSw = page.locator('[data-src-on="tidal"]');
        await tSw.waitFor();
        const put2Sent = page.waitForRequest(r => r.method() === 'PUT' && /\/sources\/tidal\/enabled$/.test(new URL(r.url()).pathname));
        await tSw.uncheck();
        await put2Sent;
        await page.locator('.nav-item[data-view="home"]').click();
        await page.waitForFunction(() => location.pathname === '/');
        holdSources = true;
        const beforeAsk2 = sourcesCalls;
        await page.locator('.nav-item[data-view="settings"]').click();
        await page.locator('#settab-services').click();
        for (let i = 0; i < 60 && sourcesCalls <= beforeAsk2; i++) await page.waitForTimeout(40);
        await fx.landed(page, /\/sources\/tidal\/enabled$/, put2Go);
        while (heldSources.length) heldSources.shift()();
        await page.waitForSelector('#servicesbox #src-tidal.off');
        const tidalPill = await page.locator('#src-tidal .pill').textContent();
        assert.equal(tidalPill.trim(), 'Off', `Music services retried when state.sources was stale too (pill="${tidalPill}")`);
        assert.deepEqual(run.state.errors, []);
      } finally {
        if (putGo) putGo();
        while (heldSources.length) heldSources.shift()();
        await context.close();
      }
    });
    assert.equal(failures, 0, `${failures} source-control cases failed`);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
