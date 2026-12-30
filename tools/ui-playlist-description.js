// A collection without a description has no Description section. The page used to end on a
// "Description" heading, an "Add one" link and a hint ("A few words about this collection, shown
// with it when you share it.") for every collection nobody had described, about 130 px on a phone
// under the songs, while the collection's ⋯ already offers "Add a description…". Now:
//   * no description: no Description heading, no Add one, no hint; the last section is plsuggest
//     and the songs are the one right before it; ⋯ › Add a description… opens the description box,
//     and saving it sends the words and draws the Description section between them with them and Edit;
//   * a description: the order is songs, description, suggestions; the section shows it with Edit
//     (named "Edit description"), which opens the box with the words in it; emptied there and saved,
//     the section goes and the keyboard focus goes on to the collection's ⋯ (not lost to the page);
//   * a listener's collection keeps Add a description… in its ⋯;
//   * no sideways scroll, no page errors.
// At 360 and 412 px (phone, also in the Android app), 768 and 1280 px.
// Real candidate assets, isolated responses: node tools/ui-playlist-description.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'playlist-description-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const WORDS = 'Songs for the long drive.';
// (one suggested song, so the Suggested songs section is on the page: a collection with none has none)
const SUG = { '/playlists/c1/suggestions': { body: { items: [{ uri: 'https://musicbrainz.org/recording/99990000-0000-4000-8000-000000000001', title: 'Suggested Tune 1', artist: 'Artist 1', track_id: 101, plays_from: 'library', reason: 'More by Artist 1' }], total: 1, offset: 0, has_more: false } } };
const withDesc = (text) => ({ ...fx.detail, playlist: { ...fx.detail.playlist, ...(text == null ? {} : { description: text }) } });

const read = (page) => page.evaluate(() => {
  const main = document.querySelector('#main');
  const secs = [...main.querySelectorAll(':scope > .section')].filter((s) => s.getClientRects().length);
  const ids = secs.map((s) => s.id);
  const heads = secs.map((s) => (s.querySelector('.section-head h3') || {}).textContent || '');
  const desc = document.querySelector('#pldesc');
  return {
    ids, heads, last: secs.length ? secs[secs.length - 1].id : null,
    desc: desc ? { text: desc.textContent.trim(), label: desc.getAttribute('aria-label') || '' } : null,
    hint: /A few words about this collection/.test(main.innerText) || /\bAdd one\b/.test(main.innerText),
    words: (() => { const s = desc && desc.closest('.section'); const p = s && s.querySelector(':scope > p'); return p ? p.textContent : null; })(),
    overflowX: document.documentElement.scrollWidth - innerWidth,
  };
});

const menuLabels = (page) => page.evaluate(() => [...document.querySelectorAll('.menu [role="menuitem"], .menu button')].filter((b) => b.getClientRects().length).map((b) => b.textContent.trim()));

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of [[360, false], [412, false], [360, true], [412, true], [768, false], [1280, false]]) {
      const at0 = `${w}${android ? ' android' : ''}`;
      // 1. No description: no section; ⋯ › Add a description… adds one
      {
        const at = `${at0} no description`;
        const fixtures = { ...SUG, '/playlists/c1': { body: withDesc(null) } };
        const run = await fx.create(browser, w, { mobile: w < 600, collections: [fx.summary], fixtures });
        if (android) await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        const { page, context, state } = run;
        const puts = [];
        await page.route('**/v1/playlists/c1', (r) => {
          if (r.request().method() === 'PUT') { puts.push(JSON.parse(r.request().postData() || '{}')); state.fixtures = { ...SUG, '/playlists/c1': { body: withDesc(WORDS) } }; }
          return r.fallback();
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#plsongs .srow');
          await page.waitForSelector('#plsuggest [data-sgadd]', { timeout: 12000 });
          await page.waitForTimeout(300);
          let r = await read(page);
          check(!r.heads.includes('Description') && !r.desc, `${at}: no Description section (sections: ${r.heads.join(', ')})`);
          check(!r.hint, `${at}: no "Add one" or hint about descriptions on the page`);
          check(r.last === 'plsuggest' && r.ids[r.ids.length - 2] === 'plsongs', `${at}: the last section is plsuggest and the songs are right before it (${r.ids.join(', ')})`);
          check(r.overflowX <= 0, `${at}: no sideways scroll (${r.overflowX})`);
          await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
          await page.screenshot({ path: path.join(SHOTS, `none-${at0.replace(' ', '-')}.png`) });
          await page.click('#plmore');
          await page.waitForSelector('.menu');
          const labels = await menuLabels(page);
          check(labels.some((l) => /^Add a description…/.test(l)), `${at}: the ⋯ menu has Add a description… (${labels.join(' | ')})`);
          await page.locator('.menu').getByText('Add a description…').click();
          await page.waitForSelector('dialog.dialog[open] [data-field]');
          const field = page.locator('dialog.dialog[open] [data-field]');
          check((await field.inputValue()) === '', `${at}: the description box opens empty`);
          await field.fill(WORDS);
          await page.locator('dialog.dialog[open]').getByRole('button', { name: 'Save' }).click();
          await page.waitForSelector('#pldesc', { timeout: 5000 }).catch(() => {});
          r = await read(page);
          check(puts.length === 1 && puts[0].description === WORDS, `${at}: saving sends the words (${JSON.stringify(puts)})`);
          check(r.ids.join(',') === 'plsongs,pldescsec,plsuggest' && r.words === WORDS && r.desc && r.desc.text === 'Edit', `${at}: the order is songs, description, suggestions with Edit (${JSON.stringify(r)})`);
          // Rename with an empty name explains why nothing was saved instead of closing silently
          await page.click('#plmore');
          await page.waitForSelector('.menu');
          await page.locator('.menu').getByText('Rename…').click();
          await page.waitForSelector('dialog.dialog[open] [data-field]');
          await page.locator('dialog.dialog[open] [data-field]').fill('   ');
          await page.locator('dialog.dialog[open]').getByRole('button', { name: 'Save' }).click();
          await page.waitForSelector('#toast.show', { timeout: 3000 }).catch(() => {});
          const msg = await page.evaluate(() => (document.querySelector('#toast') || {}).textContent || '');
          check(puts.length === 1 && /Give the collection a name/.test(msg), `${at}: blank Rename warns ("${msg}") and sends nothing (${puts.length})`);
          check(!state.errors.length, `${at}: no page errors ${state.errors.join(' ')}`);
        } finally { await context.close(); }
      }
      // 2. A description: shown with Edit, which opens the box with the words in it
      {
        const at = `${at0} with a description`;
        const fixtures = { ...SUG, '/playlists/c1': { body: withDesc(WORDS) } };
        const run = await fx.create(browser, w, { mobile: w < 600, collections: [fx.summary], fixtures });
        if (android) await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        const { page, context, state } = run;
        const puts = [];
        await page.route('**/v1/playlists/c1', (r) => {
          if (r.request().method() === 'PUT') { puts.push(JSON.parse(r.request().postData() || '{}')); state.fixtures = { ...SUG, '/playlists/c1': { body: withDesc('') } }; }
          return r.fallback();
        });
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#pldesc');
          await page.waitForSelector('#plsuggest [data-sgadd]', { timeout: 12000 });
          const r = await read(page);
          check(r.ids.join(',') === 'plsongs,pldescsec,plsuggest' && r.words === WORDS, `${at}: the order is songs, description, suggestions with the words (${r.ids.join(', ')})`);
          check(!!r.desc && r.desc.text === 'Edit' && r.desc.label === 'Edit description', `${at}: its button reads Edit, named "Edit description" (${JSON.stringify(r.desc)})`);
          check(!r.hint, `${at}: no hint about descriptions`);
          check(r.overflowX <= 0, `${at}: no sideways scroll (${r.overflowX})`);
          await page.locator('#pldesc').scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(SHOTS, `with-${at0.replace(' ', '-')}.png`) });
          await page.click('#pldesc');
          await page.waitForSelector('dialog.dialog[open] [data-field]');
          check((await page.locator('dialog.dialog[open] [data-field]').inputValue()) === WORDS, `${at}: Edit opens the box with the words in it`);
          await page.keyboard.press('Escape');
          await page.click('#plmore');
          await page.waitForSelector('.menu');
          const labels = await menuLabels(page);
          check(labels.some((l) => /^Edit description…/.test(l)), `${at}: the ⋯ menu says Edit description… (${labels.join(' | ')})`);
          await page.keyboard.press('Escape');
          await page.waitForFunction(() => !document.querySelector('.menu'), null, { timeout: 3000 }).catch(() => {});
          // Emptied with Edit from the keyboard: the section goes, the focus goes on to ⋯
          await page.focus('#pldesc');
          await page.keyboard.press('Enter');
          await page.waitForSelector('dialog.dialog[open] [data-field]');
          await page.locator('dialog.dialog[open] [data-field]').fill('');
          await page.locator('dialog.dialog[open]').getByRole('button', { name: 'Save' }).press('Enter');
          await page.waitForFunction(() => !document.querySelector('#pldesc') && !document.querySelector('dialog.dialog[open]'), null, { timeout: 5000 }).catch(() => {});
          await page.waitForFunction(() => document.activeElement && document.activeElement !== document.body, null, { timeout: 2000 }).catch(() => {});
          const after = await read(page);
          const focus = await page.evaluate(() => (document.activeElement && document.activeElement.id) || (document.activeElement || {}).tagName);
          check(puts.length === 1 && puts[0].description === '', `${at}: saving an empty box sends no words (${JSON.stringify(puts)})`);
          check(!after.heads.includes('Description') && !after.desc, `${at}: emptied, the Description section goes`);
          check(focus === 'plmore', `${at}: emptied from the keyboard, the focus goes on to the collection's ⋯ (${focus})`);
          check(!state.errors.length, `${at}: no page errors ${state.errors.join(' ')}`);
        } finally { await context.close(); }
      }
      // 3. A listener's collection without a description: Add a description… stays in its ⋯
      if (w === 360 || w === 1280) {
        const at = `${at0} listener`;
        const run = await fx.create(browser, w, { mobile: w < 600, role: 'listener', collections: [fx.summary], fixtures: { '/playlists/c1': { body: withDesc(null) } } });
        if (android) await run.context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: '0.0.0' }; });
        const { page, context, state } = run;
        try {
          await fx.go(page, '/playlist/c1');
          await page.waitForSelector('#plsongs .srow');
          await page.waitForTimeout(300);
          const r = await read(page);
          check(!r.heads.includes('Description') && !r.hint, `${at}: no Description section`);
          await page.click('#plmore');
          await page.waitForSelector('.menu');
          const labels = await menuLabels(page);
          check(labels.some((l) => /^Add a description…/.test(l)), `${at}: the ⋯ menu has Add a description… (${labels.join(' | ')})`);
          check(!state.errors.length, `${at}: no page errors ${state.errors.join(' ')}`);
        } finally { await context.close(); }
      }
    }
    // 4. Saved rename still confirms and redraws when the background list refresh fails
    {
      const at = '1280 rename with GET /playlists 500';
      const renamed = { ...fx.detail, summary: { ...fx.summary, name: 'Renamed Mix' }, playlist: { ...fx.detail.playlist, name: 'Renamed Mix' } };
      const run = await fx.create(browser, 1280, { collections: [fx.summary], fixtures: { '/playlists/c1': { body: withDesc(null) } } });
      const { page, context, state } = run;
      let failList = false;
      await page.route('**/v1/playlists', (r) => {
        if (r.request().method() === 'GET' && failList) return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'List refresh failed' }) });
        return r.fallback();
      });
      await page.route('**/v1/playlists/c1', (r) => {
        if (r.request().method() === 'PUT') { failList = true; state.fixtures = { '/playlists/c1': { body: renamed } }; }
        return r.fallback();
      });
      try {
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plmore');
        await page.click('#plmore');
        await page.waitForSelector('.menu');
        await page.locator('.menu').getByText('Rename…').click();
        await page.waitForSelector('dialog.dialog[open] [data-field]');
        await page.locator('dialog.dialog[open] [data-field]').fill('Renamed Mix');
        // (looked for from before Save on: a toast is emptied after about 4 s, a busy machine takes longer for the draw)
        const toasted = page.waitForFunction(() => { const t = document.querySelector('#toast')?.textContent.trim() || ''; return /Renamed to/.test(t) && t; }, null, { timeout: 15000 }).then((h) => h.jsonValue(), () => '');
        await page.locator('dialog.dialog[open]').getByRole('button', { name: 'Save' }).click();
        await page.waitForFunction(() => document.querySelector('#main h1')?.textContent.trim() === 'Renamed Mix', null, { timeout: 15000 }).catch(() => {});
        const h1 = await page.evaluate(() => document.querySelector('#main h1')?.textContent.trim() || '');
        const toastMsg = await toasted;
        const toastErr = await page.evaluate(() => !!document.querySelector('#toast.error'));
        // (the kept list has the new name too: Add to collection… offers it under that)
        await page.click('#plsongs [data-smore="0"]');
        await page.locator('.popover.menu .pop-item', { hasText: 'Add to collection' }).click();
        await page.waitForSelector('dialog[open] [data-ppi] .name');
        const names = await page.locator('dialog[open] [data-ppi] .name').allInnerTexts();
        check(names.includes('Renamed Mix') && failList, `${at}: Add to collection… offers the new name (${JSON.stringify(names)})`);
        check(h1 === 'Renamed Mix' && /Renamed to “Renamed Mix”/.test(toastMsg) && !toastErr, `${at}: heading updated and confirmation shown (${h1}, "${toastMsg}", err=${toastErr})`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' ')}`);
      } finally { await context.close(); }
    }
    // 5. Emptying the description, then a click elsewhere while the collections are read again (the dialog is closed by then): the focus isn't taken to ⋯
    {
      const at = '1280 clear description while focus moved';
      const run = await fx.create(browser, 1280, { collections: [fx.summary], fixtures: { '/playlists/c1': { body: withDesc(WORDS) } } });
      const { page, context, state } = run;
      let saved = false; let asked; const listAsked = new Promise((res) => { asked = res; }); let letGo;
      await page.route('**/v1/playlists/c1', async (r) => {
        if (r.request().method() === 'PUT') { state.fixtures = { '/playlists/c1': { body: withDesc('') } }; saved = true; }
        return r.fallback();
      });
      await page.route('**/v1/playlists', async (r) => {
        if (r.request().method() === 'GET' && saved) { const go = new Promise((res) => { letGo = res; }); asked(); await go; }
        return r.fallback();
      });
      try {
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#pldesc');
        await page.focus('#pldesc');
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog.dialog[open] [data-field]');
        await page.locator('dialog.dialog[open] [data-field]').fill('');
        await page.locator('dialog.dialog[open]').getByRole('button', { name: 'Save' }).press('Enter');
        await listAsked;
        await page.waitForSelector('dialog.dialog[open]', { state: 'detached' });
        await page.locator('.topbar').click({ position: { x: 200, y: 4 } }); // (outside #main: the focus is on the page itself, BODY)
        check(await page.evaluate(() => document.activeElement === document.body && !!document.querySelector('#pldesc')), `${at}: clicked elsewhere before the page is drawn again`);
        letGo();
        await page.waitForFunction(() => !document.querySelector('#pldesc'), null, { timeout: 15000 });
        await page.waitForTimeout(100);
        const focusTag = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
        check(focusTag === 'BODY', `${at}: focus is not pulled back to #plmore after user clicked elsewhere (${focusTag})`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' ')}`);
      } finally { await context.close(); }
    }
    // 6. Cancelled while Rename is still being saved, and another collection opened: the late answer doesn't draw that one again
    {
      const at = '1280 navigate away while slow rename PUT is in flight';
      const c2 = { id: 'c2', name: 'Other Mix', items: 0, covers: [], visibility: 'private', synced: false, layout: 'list' };
      const c2Detail = { summary: c2, playlist: { ...c2, items: [] }, tracks: [], entries: [], local_tracks: [] };
      const renamed = { ...fx.detail, summary: { ...fx.summary, name: 'Renamed Mix' }, playlist: { ...fx.detail.playlist, name: 'Renamed Mix' } };
      const run = await fx.create(browser, 1280, {
        collections: [fx.summary, c2],
        fixtures: {
          '/playlists/c1': { body: withDesc(null) },
          '/playlists/c2': { body: c2Detail },
          '/playlists/c2/play-from': { body: { order: { order: ['library'], services: [] }, own_order: false, items: [] } },
        },
      });
      const { page, context, state } = run;
      let releasePut; const putStarted = new Promise((res) => { releasePut = res; }); let holdPut;
      let c2Reads = 0;
      await page.route('**/v1/playlists/c2', (r) => {
        if (r.request().method() === 'GET') c2Reads++;
        return r.fallback();
      });
      await page.route('**/v1/playlists/c1', async (r) => {
        if (r.request().method() === 'PUT') {
          state.fixtures = { ...state.fixtures, '/playlists/c1': { body: renamed } };
          releasePut();
          await new Promise((res) => { holdPut = res; });
        }
        return r.fallback();
      });
      try {
        await fx.go(page, '/playlist/c1');
        await page.waitForSelector('#plmore');
        await page.click('#plmore');
        await page.waitForSelector('.menu');
        await page.locator('.menu').getByText('Rename…').click();
        await page.waitForSelector('dialog.dialog[open] [data-field]');
        await page.locator('dialog.dialog[open] [data-field]').fill('Renamed Mix');
        await page.locator('dialog.dialog[open]').getByRole('button', { name: 'Save' }).click();
        await putStarted;
        await page.keyboard.press('Escape');
        await page.waitForSelector('dialog.dialog[open]', { state: 'detached' });
        await page.click('[data-back="playlists"]');
        await page.waitForSelector('[data-pl="c2"]');
        await page.click('[data-pl="c2"]');
        await page.waitForFunction(() => document.querySelector('#main h1')?.textContent.trim() === 'Other Mix', null, { timeout: 5000 });
        const readsBefore = c2Reads;
        const listRead = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/v1/playlists', { timeout: 15000 });
        const said = page.waitForFunction(() => /Renamed to/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 15000 }).then(() => true, () => false);
        holdPut();
        await listRead; // (the collections read again: the page would be drawn right after it)
        check(await said, `${at}: the late answer is said`);
        await page.waitForTimeout(250);
        check(c2Reads === readsBefore, `${at}: late PUT completion does not re-render /playlist/c2 (${readsBefore} vs ${c2Reads})`);
        check(!state.errors.length, `${at}: no page errors ${state.errors.join(' ')}`);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
