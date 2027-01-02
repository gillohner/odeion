// Regression tests for Suggested songs keyboard focus and collection count sync:
//   * Dismissing ("Not this") or adding (+) the last suggested song on a collection or smart
//     collection keeps keyboard focus on the Suggested songs heading (never body), and focuses
//     the next suggested song's action when more arrive.
//   * When !has_more at offset 0, removing the last suggestion shows "No suggested songs right now."
//     immediately without flashing "Finding songs for this collection…".
//   * Adding a suggested song on a collection updates state.playlists via postPlaylistItems so
//     Add to collection… / Collections reflect the updated song count immediately.
//   * Moving focus away before a held write/read finishes does not steal focus back.
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = process.argv[3] || process.env.PM_UI_SHOTS || '';
const REPO = path.resolve(__dirname, '..');
const EMPTY = { items: [], total: 0, offset: 0, has_more: false };

const sugItem = (n) => ({
  uri: `https://musicbrainz.org/recording/99990000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  title: `Suggested Tune ${n}`,
  artist: `Artist ${n}`,
  track_id: 100 + n,
  plays_from: 'library',
  reason: 'Tagged #ambient',
});

let passed = 0;
let failed = 0;
const check = (ok, label) => {
  if (ok) { passed++; console.log(`  ok    ${label}`); }
  else { failed++; console.error(`  FAIL  ${label}`); }
};

const json = (route, body, status = 200) => route.fulfill({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

const waitFor = async (page, fn, arg, label, ms = 10000) => {
  try {
    await page.waitForFunction(fn, arg, { timeout: ms });
  } catch (e) {
    throw new Error(`${label}: ${e.message}`);
  }
};

const activeInfo = (page, sel) => page.evaluate((s) => {
  const a = document.activeElement;
  const sec = document.querySelector(s);
  return {
    tag: a ? a.tagName : null,
    id: a ? a.id || null : null,
    attr: a ? (a.getAttribute('data-sgadd') ?? a.getAttribute('data-sgno') ?? null) : null,
    inSec: !!(a && sec && sec.contains(a)),
    isHeading: !!(a && sec && a === sec.querySelector('h3')),
    text: a ? a.textContent.trim().slice(0, 40) : null,
  };
}, sel);

const shot = async (page, name) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, mobile, label] of [[1280, false, 'desktop'], [768, false, 'tablet'], [390, true, 'phone']]) {
      const at0 = `${label} (${width})`;

      // 1. Collection: dismiss last suggestion (!has_more) and add last suggestion (!has_more)
      //    plus playlist count sync in Add to collection… without reloading.
      for (const act of ['no', 'add']) {
        const at = `${at0} collection ${act === 'no' ? 'dismiss' : 'add'} last (!has_more)`;
        let sugAnswer = { items: [sugItem(1)], total: 1, offset: 0, has_more: false };
        let plItemsCount = 2;
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks: [fx.track, fx.track2],
          collections: [{ ...fx.summary, items: 2 }],
          fixtures: {
            ...fx.twoSongs,
            '/playlists/c1': { body: fx.detail2 },
          },
        });
        await page.route(/\/v1\/playlists\/c1\/suggestions/, (route) => {
          const u = new URL(route.request().url());
          if (u.pathname.endsWith('/dismiss')) {
            sugAnswer = EMPTY;
            return json(route, {});
          }
          return json(route, sugAnswer);
        });
        await page.route(/\/v1\/playlists\/c1\/items$/, (route) => {
          if (route.request().method() !== 'POST') return route.fallback();
          sugAnswer = EMPTY;
          plItemsCount = 3;
          return json(route, { summary: { ...fx.summary, items: plItemsCount } });
        });
        try {
          await fx.go(page, '/collections');
          await waitFor(page, () => !!document.querySelector('#pllist .tile'), null, `${at}: collections tile`);
          await page.click('#pllist .tile');
          const btnSel = `#plsuggest [data-sg${act}="0"]`;
          await waitFor(page, (s) => !!document.querySelector(s), btnSel, `${at}: wait ${btnSel}`);
          await page.evaluate(() => {
            window.__sawFindingAfterWrite = false;
            const box = document.querySelector('#plsuggest');
            if (!box) return;
            const obs = new MutationObserver(() => {
              if (window.__afterWrite && /Finding songs/.test(box.textContent || '')) {
                window.__sawFindingAfterWrite = true;
              }
            });
            obs.observe(box, { childList: true, subtree: true, characterData: true });
          });
          await page.focus(btnSel);
          await page.evaluate(() => { window.__afterWrite = true; });
          const nextGet = page.waitForResponse(
            (r) => r.request().method() === 'GET' && /\/v1\/playlists\/c1\/suggestions/.test(new URL(r.url()).pathname),
            { timeout: 10000 },
          );
          await page.keyboard.press('Enter');
          await nextGet;
          await waitFor(page, () => /No suggested songs/.test(document.querySelector('#plsuggest')?.textContent || ''), null, `${at}: empty text`);
          const info = await activeInfo(page, '#plsuggest');
          const flashed = await page.evaluate(() => !!window.__sawFindingAfterWrite);
          check(info.inSec && info.isHeading, `${at}: focus lands on Suggested songs heading (${JSON.stringify(info)})`);
          check(!flashed, `${at}: does not flash "Finding songs" when !has_more`);
          if (act === 'add') {
            // Check state.playlists summary updated in-memory via postPlaylistItems without another GET /playlists
            const hitsAfterAdd = state.hits.filter((h) => h.v === '/playlists' && h.m === 'GET' && !h.q).length;
            await page.click('#plsongs [data-smore="0"]');
            await waitFor(page, () => [...document.querySelectorAll('.menu [role="menuitem"]')].some((e) => /Add to collection/.test(e.textContent)), null, `${at}: Add to collection item`);
            await page.click('.menu [role="menuitem"]:has-text("Add to collection")');
            await waitFor(page, () => !!document.querySelector('#pplist [data-ppi="0"]'), null, `${at}: picker row`);
            const pickerText = await page.textContent('#pplist [data-ppi="0"]');
            const hitsAfterPicker = state.hits.filter((h) => h.v === '/playlists' && h.m === 'GET' && !h.q).length;
            check(/3 items/.test(pickerText || '') && hitsAfterPicker === hitsAfterAdd, `${at}: Add to collection… shows updated 3 items without extra GET /playlists (${JSON.stringify(pickerText)}, hits ${hitsAfterAdd}->${hitsAfterPicker})`);
            await page.click('[data-ppclose]');
          }
          await shot(page, `col-${act}-empty-${width}`);
          check(!state.errors.length, `${at}: no page errors`);
        } finally { await context.close(); }
      }

      // 2. Collection & Smart collection: dismiss/add last item on page 1 when has_more: true
      //    and next read returns EMPTY -> focus moves to Suggested songs heading;
      //    when next read returns a new item -> focus moves to that item's action button.
      for (const [kind, id, act, nextHasItem] of [
        ['playlists', 'c1', 'no', false],
        ['playlists', 'c1', 'add', false],
        ['playlists', 'c1', 'add', true],
        ['smart', 'sm-1', 'no', false],
        ['smart', 'sm-1', 'add', false],
        ['smart', 'sm-1', 'add', true],
      ]) {
        const at = `${at0} ${kind} ${act} (has_more->${nextHasItem ? 'item' : 'empty'})`;
        const sel = kind === 'smart' ? '#smsuggest' : '#plsuggest';
        let phase = 1;
        let sugHold = null;
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks: [fx.track, fx.track2],
          collections: [{ ...fx.summary, items: 2 }],
          fixtures: {
            ...fx.twoSongs,
            '/playlists/c1': { body: fx.detail2 },
            '/smart/sm-1/tracks': {
              body: {
                playlist: { id: 'sm-1', name: 'Chill tags', tags: ['ambient'], reach: 'all', match: 'any', items: 1 },
                items: [{ uri: fx.SONG, track: fx.track, track_id: 1, plays_from: { service: 'library', label: 'Your library' } }],
                matched: 1,
                partial: false,
              },
            },
          },
        });
        await page.route(new RegExp(`/v1/${kind}/${id}/suggestions`), async (route) => {
          const u = new URL(route.request().url());
          if (u.pathname.endsWith('/dismiss')) {
            phase = 2;
            return json(route, {});
          }
          if (phase === 2 && sugHold) await sugHold.wait;
          const items = phase === 1
            ? [sugItem(1)]
            : (nextHasItem ? [sugItem(2)] : []);
          return json(route, { items, total: items.length, offset: 0, has_more: phase === 1 });
        });
        await page.route(kind === 'smart' ? new RegExp(`/v1/smart/${id}/pin$`) : new RegExp(`/v1/playlists/${id}/items$`), (route) => {
          if (route.request().method() !== 'POST') return route.fallback();
          phase = 2;
          return json(route, kind === 'smart' ? { id, pinned: [sugItem(1).uri] } : { summary: { ...fx.summary, items: 3 } });
        });
        try {
          await fx.go(page, kind === 'smart' ? `/smart/${id}` : `/playlist/${id}`);
          const btnSel = `${sel} [data-sg${act}="0"]`;
          await waitFor(page, (s) => !!document.querySelector(s), btnSel, `${at}: wait ${btnSel}`);
          sugHold = fx.held();
          await page.focus(btnSel);
          const nextGet = page.waitForRequest(
            (r) => r.method() === 'GET' && r.url().includes(`/v1/${kind}/${id}/suggestions`) && phase === 2,
            { timeout: 10000 },
          );
          await page.keyboard.press('Enter');
          await nextGet;
          await fx.landed(page, new RegExp(`/v1/${kind}/${id}/suggestions`), () => { const h = sugHold; sugHold = null; h.go(); });
          if (nextHasItem) {
            await waitFor(page, (s) => /Suggested Tune 2/.test(document.querySelector(s)?.textContent || ''), sel, `${at}: Suggested Tune 2`);
            const info = await activeInfo(page, sel);
            check(info.inSec && info.attr === '0' && info.tag === 'BUTTON', `${at}: focus moves to next item's button (${JSON.stringify(info)})`);
          } else {
            await waitFor(page, (s) => /No suggested songs/.test(document.querySelector(s)?.textContent || ''), sel, `${at}: No suggested songs`);
            const info = await activeInfo(page, sel);
            check(info.inSec && info.isHeading, `${at}: focus moves to Suggested songs heading (${JSON.stringify(info)})`);
          }
          check(!state.errors.length, `${at}: no page errors`);
        } finally { await context.close(); }
      }

      // 3. Wrap from Show others (offset > 0, !has_more) back to offset 0, plus error retry focus,
      //    and guard that moving focus away does not steal focus back.
      if (width === 1280) {
        {
          const at = `${at0} Show others wrap back to offset 0`;
          let page2Dismissed = false;
          let wrapHold = null;
          const { context, page, state } = await fx.create(browser, width, {
            mobile,
            tracks: [fx.track, fx.track2],
            collections: [{ ...fx.summary, items: 2 }],
            fixtures: { ...fx.twoSongs, '/playlists/c1': { body: fx.detail2 } },
          });
          await page.route(/\/v1\/playlists\/c1\/suggestions/, async (route) => {
            const u = new URL(route.request().url());
            if (u.pathname.endsWith('/dismiss')) { page2Dismissed = true; return json(route, {}); }
            const off = Number(u.searchParams.get('offset') || 0);
            if (off > 0) {
              return json(route, page2Dismissed ? EMPTY : { items: [sugItem(11)], total: 1, offset: 10, has_more: false });
            }
            if (page2Dismissed && wrapHold) await wrapHold.wait;
            return json(route, page2Dismissed
              ? { items: [sugItem(2)], total: 1, offset: 0, has_more: false }
              : { items: [sugItem(1)], total: 2, offset: 0, has_more: true, next_offset: 10 });
          });
          try {
            await fx.go(page, '/playlist/c1');
            await waitFor(page, () => !!document.querySelector('#plsuggest #sgsothers:not([hidden])'), null, `${at}: wait Show others`);
            await page.click('#plsuggest #sgsothers');
            await waitFor(page, () => /Suggested Tune 11/.test(document.querySelector('#plsuggest')?.textContent || ''), null, `${at}: page 2 item`);
            wrapHold = fx.held();
            await page.focus('#plsuggest [data-sgno="0"]');
            const wrapReq = page.waitForRequest((r) => r.method() === 'GET' && /\/v1\/playlists\/c1\/suggestions\?offset=0$/.test(r.url()) && page2Dismissed, { timeout: 10000 });
            await page.keyboard.press('Enter');
            await wrapReq;
            const flashed = await page.evaluate(() => /No suggested songs/.test(document.querySelector('#plsuggest')?.textContent || ''));
            await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => { const h = wrapHold; wrapHold = null; h.go(); });
            await waitFor(page, () => /Suggested Tune 2/.test(document.querySelector('#plsuggest')?.textContent || ''), null, `${at}: wrapped item`);
            const info = await activeInfo(page, '#plsuggest');
            check(!flashed, `${at}: does not flash "No suggested songs" before offset=0 arrives`);
            check(info.inSec && info.attr === '0' && info.tag === 'BUTTON', `${at}: focus lands on wrapped item button (${JSON.stringify(info)})`);
            check(!state.errors.length, `${at}: no page errors`);
          } finally { await context.close(); }
        }

        {
          const at = `${at0} follow-up read failure after last dismiss moves focus to #sgsretry`;
          let dismissed = false;
          let failHold = fx.held();
          const { context, page, state } = await fx.create(browser, width, {
            mobile,
            tracks: [fx.track, fx.track2],
            collections: [{ ...fx.summary, items: 2 }],
            fixtures: { ...fx.twoSongs, '/playlists/c1': { body: fx.detail2 } },
          });
          await page.route(/\/v1\/playlists\/c1\/suggestions/, async (route) => {
            const u = new URL(route.request().url());
            if (u.pathname.endsWith('/dismiss')) { dismissed = true; return json(route, {}); }
            if (dismissed) {
              if (failHold) await failHold.wait;
              return json(route, { error: 'Suggestions failed' }, 500);
            }
            return json(route, { items: [sugItem(1)], total: 1, offset: 0, has_more: false });
          });
          try {
            await fx.go(page, '/playlist/c1');
            await waitFor(page, () => !!document.querySelector('#plsuggest [data-sgno="0"]'), null, `${at}: wait sgno`);
            await page.focus('#plsuggest [data-sgno="0"]');
            const nextReq = page.waitForRequest((r) => r.method() === 'GET' && /\/v1\/playlists\/c1\/suggestions/.test(new URL(r.url()).pathname) && dismissed, { timeout: 10000 });
            await page.keyboard.press('Enter');
            await nextReq;
            await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => { const h = failHold; failHold = null; h.go(); });
            await waitFor(page, () => !!document.querySelector('#plsuggest #sgsretry'), null, `${at}: wait #sgsretry`);
            const info = await activeInfo(page, '#plsuggest');
            check(info.id === 'sgsretry' && info.inSec, `${at}: focus moves to #sgsretry (${JSON.stringify(info)})`);
            check(!state.errors.length, `${at}: no page errors`);
          } finally { await context.close(); }
        }

        const at = `${at0} does not steal focus moved elsewhere`;
        let phase = 1;
        let sugHold = fx.held();
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks: [fx.track, fx.track2],
          collections: [{ ...fx.summary, items: 2 }],
          fixtures: {
            ...fx.twoSongs,
            '/playlists/c1': { body: fx.detail2 },
          },
        });
        await page.route(/\/v1\/playlists\/c1\/suggestions/, async (route) => {
          const u = new URL(route.request().url());
          if (u.pathname.endsWith('/dismiss')) { phase = 2; return json(route, {}); }
          if (phase === 2 && sugHold) await sugHold.wait;
          return json(route, phase === 1 ? { items: [sugItem(1)], total: 1, offset: 0, has_more: true } : { items: [sugItem(2)], total: 1, offset: 0, has_more: false });
        });
        try {
          await fx.go(page, '/collections');
          await waitFor(page, () => !!document.querySelector('#pllist .tile'), null, `${at}: collections tile`);
          await fx.go(page, '/playlist/c1');
          await waitFor(page, () => !!document.querySelector('#plsuggest [data-sgno="0"]'), null, `${at}: wait sgno`);
          await page.focus('#plsuggest [data-sgno="0"]');
          const nextGet = page.waitForRequest(
            (r) => r.method() === 'GET' && /\/v1\/playlists\/c1\/suggestions/.test(new URL(r.url()).pathname) && phase === 2,
            { timeout: 10000 },
          );
          await page.keyboard.press('Enter');
          await nextGet;
          await page.mouse.click(5, 5);
          await fx.landed(page, /\/v1\/playlists\/c1\/suggestions/, () => { const h = sugHold; sugHold = null; h.go(); });
          const info = await activeInfo(page, '#plsuggest');
          check(info.tag === 'BODY' && !info.inSec, `${at}: clicking elsewhere keeps focus out of #plsuggest (${JSON.stringify(info)})`);
          check(!state.errors.length, `${at}: no page errors`);
        } finally { await context.close(); }
      }

      // 4. Conflicting + and Not this on the same suggested song while write is in flight fires once,
      //    and a failed write shows an error toast without dropping the row or leaving the section pinned open on empty redraw.
      if (width === 390) {
        const at = `${at0} conflicting add/dismiss while in flight and failed write`;
        let pinHold = fx.held();
        let pinCalls = 0;
        let dismissCalls = 0;
        let failPin = true;
        const { context, page, state } = await fx.create(browser, width, {
          mobile,
          tracks: [fx.track, fx.track2],
          collections: [{ ...fx.summary, items: 2 }],
          fixtures: {
            ...fx.twoSongs,
            '/smart/sm-1/tracks': {
              body: {
                playlist: { id: 'sm-1', name: 'Chill tags', tags: ['ambient'], reach: 'all', match: 'any', items: 1 },
                items: [{ uri: fx.SONG, track: fx.track, track_id: 1, plays_from: { service: 'library', label: 'Your library' } }],
                matched: 1,
                partial: false,
              },
            },
          },
        });
        await page.route(/\/v1\/smart\/sm-1\/suggestions/, (route) => {
          const u = new URL(route.request().url());
          if (u.pathname.endsWith('/dismiss')) {
            dismissCalls++;
            return json(route, {});
          }
          return json(route, { items: [sugItem(1)], total: 1, offset: 0, has_more: false });
        });
        await page.route(/\/v1\/smart\/sm-1\/pin$/, async (route) => {
          if (route.request().method() !== 'POST') return route.fallback();
          pinCalls++;
          if (pinHold) await pinHold.wait;
          if (failPin) return json(route, { error: 'Could not pin song' }, 500);
          return json(route, { id: 'sm-1', pinned: [sugItem(1).uri] });
        });
        try {
          await fx.go(page, '/smart/sm-1');
          await waitFor(page, () => !!document.querySelector('#smsuggest [data-sgadd="0"]'), null, `${at}: wait sgadd`);
          const pinReq = page.waitForRequest((r) => r.method() === 'POST' && /\/v1\/smart\/sm-1\/pin$/.test(r.url()), { timeout: 10000 });
          await page.click('#smsuggest [data-sgadd="0"]');
          await pinReq;
          // Tap "Not this" on the same song while POST /pin is still in flight -> must be ignored
          await page.click('#smsuggest [data-sgno="0"]');
          await page.waitForTimeout(80);
          check(pinCalls === 1 && dismissCalls === 0, `${at}: dismiss ignored while pin is in flight on same song (pin=${pinCalls}, dismiss=${dismissCalls})`);
          const h = pinHold; pinHold = null; h.go();
          await waitFor(page, () => /Could not pin song/.test(document.querySelector('#toast')?.textContent || ''), null, `${at}: error toast on failed pin`);
          check((await page.locator('#smsuggest [data-sgadd="0"]').count()) === 1, `${at}: failed pin keeps suggestion row on screen`);
          check(!state.errors.length, `${at}: no page errors`);
        } finally { await context.close(); }
      }
    }
  } catch (e) {
    check(false, `run: ${e.message}`);
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
