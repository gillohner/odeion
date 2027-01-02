// Phone UX checks on Person, Shared collection, and Item "In collections" pages:
//   1. Person page: Copy the whole key (.icon-btn.sm) keeps its 28 px look while reaching >= 44 px
//      to tap on phones (both touch screens and Layout > Phone), without overlapping other buttons;
//      desktop keeps its compact 28 px hit box.
//   2. Shared collection: the author's name or short Pubky key (#shauthor > span) stays on one line at 320 px. Where it
//      has no room (200% Android text zoom) it goes on in a second line of its own box, never cut off.
//   3. Item page "In collections" (#icollections): a long collection name truncates with an ellipsis
//      while keeping the "Yours" pill inside the row and viewport, the author's short key stays on
//      one line, and the heading wraps cleanly under 200% text zoom.
// Real candidate assets, isolated responses: node tools/ui-phone-social-collections.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-social-collections-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

const SONG = 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69';
const LINK = 'https://example.com/liner-notes';
const PK1 = 'pk' + 'a'.repeat(50);
const PK2 = 'pb' + 'o'.repeat(50);
const SHID = '0000000000001';

const fixtures = {
  '/pubky': { body: { user: { pubky: PK1, name: 'Alice' } } },
  '/profiles': { body: [{ pubky: PK1, name: 'Alice' }, { pubky: PK2, name: 'Bob Listener' }] },
  [`/profiles/${PK2}`]: {
    body: {
      pubky: PK2,
      name: 'Bob Listener',
      bio: 'Crate digger and playlist curator',
      status: 'Listening to Journey',
      known: true,
      following: false,
      followed_by: true,
      followers: 12,
      following_count: 5,
      profile_url: `https://pubky.app/profile/${PK2}`,
      links: [],
      tags: [['ambient', 9]],
      tagged: [{ id: 'lib-1', kind: 'song', title: fx.track.title, subtitle: 'Sefa, Dr. Peacock', image: null }],
    },
  },
  [`/shared/${PK2}/playlists`]: { body: [{ id: SHID, name: 'Shared Night Drive', items: 2 }] },
  [`/shared/${PK2}/playlists/${SHID}`]: {
    body: {
      summary: { id: SHID, name: 'Shared Night Drive', description: 'Curated night tracks', link: `pubky://${PK2}/pub/social/v1/posts/${SHID}` },
      entries: [{ kind: 'track', uri: SONG }, { kind: 'link', uri: LINK }],
      play_from: {
        items: [
          { index: 0, uri: SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', track_id: 1, plays_from: { service: 'library', label: 'Your library' } },
          { index: 1, uri: LINK, plays_from: null },
        ],
      },
    },
  },
  '/item/song/lib-1/extras': {
    body: {
      related: [],
      concerts: [],
      similar: [],
      collections: {
        count: 5,
        items: [
          { id: SHID, author: PK1, name: 'My Public Ambient Mix With A Very Long Title', mine: true },
          { id: SHID, author: PK2, name: 'Late Night Synth & Hardcore Selection', mine: false },
        ],
      },
    },
  },
  '/tags': { body: { uri: SONG, tags: [] } },
  '/discover/uri': { body: { uri: SONG, indexed: true, taggers: 0, tags: [], faces: {} } },
  '/comments': { body: { indexed: true, comments: [] } },
  '/reviews': { body: { reviews: [] } },
};

// How the author's key in a shared collection's header is drawn: its box, its lines, and whether some of it is cut off or runs out
const authorKey = (page, words) => page.evaluate((w) => {
  const c = document.querySelector('.eyebrow :is(code, #shauthor > span)');
  if (w) c.textContent = w;
  const range = document.createRange(); range.selectNodeContents(c);
  return {
    rects: c.getClientRects().length,
    lines: new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size,
    cut: c.scrollWidth > c.clientWidth + 1,
    right: c.getBoundingClientRect().right,
    heroRight: document.querySelector('#main > .hero').getBoundingClientRect().right,
    // (the page scrolls inside #main, and a phone's innerWidth grows with a page too wide)
    overflow: Math.max(...[document.documentElement, document.getElementById('main')].map((n) => n.scrollWidth - n.clientWidth)) > 0,
  };
}, words);

const reach = (page, sel) => page.locator(sel).first().evaluate((el) => {
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const b = el.getBoundingClientRect();
  const cx = b.left + b.width / 2;
  const cy = b.top + b.height / 2;
  const on = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === el || el.contains(t)); };
  const out = (dx, dy) => { let d = 0; while (d < 40 && on(cx + dx * (d + 0.5), cy + dy * (d + 0.5))) d += 0.5; return d; };
  return {
    w: b.width,
    h: b.height,
    hitW: out(-1, 0) + out(1, 0),
    hitH: out(0, -1) + out(0, 1),
    cx,
    cy,
    top: cy - out(0, -1),
    bottom: cy + out(0, 1),
    right: cx + out(1, 0),
  };
});

async function checkPerson(browser, width, opts, label) {
  const unfollowFixtures = {
    ...fixtures,
    '/shared/following': {
      body: [
        { user: PK2, id: SHID, link: `pubky://${PK2}/pub/social/v1/posts/${SHID}`, name: 'Gone Shared Mix', items: 0, covers: [], gone: true },
      ],
    },
  };
  const { page, context, state } = await fx.create(browser, width, { ...opts, fixtures: unfollowFixtures });
  try {
    if (opts.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
    if (opts.phoneShell) {
      await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
    }
    await fx.go(page, `/person/${PK2}`);
    await page.waitForSelector('[data-copykey]');
    await sleep(250);
    const r = await reach(page, '[data-copykey]');
    check(Math.abs(r.w - 28) < 1 && Math.abs(r.h - 28) < 1, `${label}: Copy key button stays visually 28x28 px (${r.w.toFixed(1)}x${r.h.toFixed(1)})`);
    if (opts.expect44) {
      check(r.hitW >= 43.5 && r.hitH >= 43.5, `${label}: Copy key hit area >= 44x44 px (${r.hitW.toFixed(1)}x${r.hitH.toFixed(1)})`);
      // Tap 20.1 px right of center (outside both 28 px and 40 px hit boxes, inside 44 px even under :active scale)
      check(r.right - r.cx >= 21.5, `${label}: Copy key reaches >= 21.5 px right of center (${(r.right - r.cx).toFixed(1)} px)`);
      await page.mouse.click(r.cx + 20.1, r.cy);
      const toasted = await page.waitForFunction(() => /Key copied|pb/.test(document.querySelector('.toast')?.textContent || ''), null, { timeout: 3000 }).then(() => true, () => false);
      check(toasted, `${label}: tapping outside the 28 px icon inside its 44 px reach copies the key`);
    } else {
      check(r.hitW <= 30 && r.hitH <= 30, `${label}: desktop Copy key keeps its compact 28 px hit box (${r.hitW.toFixed(1)}x${r.hitH.toFixed(1)})`);
    }
    if (opts.expect44 && width === 360) {
      await textZoom(page, 2);
      await page.evaluate(() => { document.querySelector('.pkey code').textContent = '12345678901234567890'; });
      await sleep(150);
      const sq = await reach(page, '[data-copykey]');
      const okFit = await page.evaluate(() => Math.max(...[document.documentElement, document.getElementById('main')].map((n) => n.scrollWidth - n.clientWidth)) <= 0);
      check(Math.abs(sq.w - 28) < 1 && sq.hitW >= 43.5 && okFit, `${label} z200: Copy key keeps 28 px width and >= 44 px reach beside a wide key (${sq.w.toFixed(1)} px, hit=${sq.hitW.toFixed(1)} px)`);
    }
    if (opts.expect44) {
      // Collections > Following: Unfollow tile button reaches >= 44 px in both touch phones and Layout: Phone,
      // and clicking empty heading area during an in-flight Unfollow does not pull focus to #plnew.
      await fx.go(page, '/playlists');
      await page.waitForSelector('[data-funfollow="0"]');
      await sleep(150);
      const uf = await reach(page, '[data-funfollow="0"]');
      check(uf.hitW >= 43.5 && uf.hitH >= 43.5, `${label}: Collections Following Unfollow reach >= 44x44 px (${uf.hitW.toFixed(1)}x${uf.hitH.toFixed(1)})`);
      if (opts.phoneShell) await page.screenshot({ path: path.join(SHOTS, `following-unfollow-${label}.png`) });
      if (width === 360) {
        // The fake node keeps an Unfollow, as a node does: a list asked for before it still has the tile, one asked for after it hasn't.
        // `folGate` holds the lists asked for from then on, `folAsks` has every request for one.
        const gone = unfollowFixtures['/shared/following'].body;
        let followed = gone; let folGate = null; const folAsks = [];
        await context.route('**/v1/shared/following*', async (route) => {
          const rows = followed; const gate = folGate; folAsks.push(route.request());
          if (gate) await gate;
          return route.fulfill({ json: rows });
        });
        const until = async (fn) => { for (let k = 0; k < 500 && !fn(); k++) await sleep(20); return fn(); };
        const openFollowing = async () => { followed = gone; await fx.go(page, '/playlists'); await page.waitForSelector('[data-funfollow="0"]'); };
        let bmGate = null; let bmFail = false;
        await context.route('**/v1/bookmarks*', async (route) => {
          if (route.request().method() === 'DELETE') {
            const fail = bmFail; if (bmGate) await bmGate;
            if (fail) return route.fulfill({ status: 500, json: { error: 'Not removed' } });
            followed = [];
            return route.fulfill({ json: { ok: true } });
          }
          return route.continue();
        });
        let releaseBm;
        bmGate = new Promise((res) => { releaseBm = res; });
        await page.locator('[data-funfollow="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !!document.querySelector('[data-funfollow="0"][aria-busy="true"]'), null, { timeout: 3000 });
        const pb = await page.locator('.player').boundingBox();
        await page.mouse.click(2, pb.y + 10);
        releaseBm();
        bmGate = null;
        await page.waitForFunction(() => !document.querySelector('[data-funfollow]'), null, { timeout: 3000 });
        const actId = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || '');
        check(actId === 'BODY', `${label}: tapping empty margin while Unfollow runs does not pull focus to #plnew (active=${actId})`);

        // The same when Unfollow fails: the button stays, the focus isn't put back on it
        await openFollowing();
        bmFail = true; bmGate = new Promise((res) => { releaseBm = res; });
        await page.locator('[data-funfollow="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !!document.querySelector('[data-funfollow="0"][aria-busy="true"]'), null, { timeout: 3000 });
        await page.mouse.click(2, pb.y + 10);
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        releaseBm();
        bmGate = null; bmFail = false;
        await page.waitForFunction(() => /Not removed/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 });
        const failId = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || '');
        check(failId === 'BODY' && (await page.locator('[data-funfollow="0"]').count()) === 1, `${label}: tapping empty margin while an Unfollow fails does not pull focus back onto it (active=${failId})`);

        // Pressing the same busy Unfollow button again still moves focus to #plnew once removed (watchAct(had, b))
        await openFollowing();
        bmGate = new Promise((res) => { releaseBm = res; });
        await page.locator('[data-funfollow="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !!document.querySelector('[data-funfollow="0"][aria-busy="true"]'), null, { timeout: 3000 });
        await page.locator('[data-funfollow="0"]').click({ force: true });
        releaseBm();
        bmGate = null;
        await page.waitForFunction(() => !document.querySelector('[data-funfollow]'), null, { timeout: 3000 });
        const movedToNew = await page.evaluate(() => document.activeElement?.id === 'plnew');
        check(movedToNew, `${label}: repeating press on busy Unfollow keeps focus transition to #plnew`);

        // (the page drawn again by an event: the button there before is marked, the one read after it is another)
        const markUnfollow = () => page.evaluate(() => { document.querySelector('[data-funfollow="0"]').dataset.before = '1'; });
        const drawnAgain = () => page.waitForFunction(() => { const b = document.querySelector('[data-funfollow="0"]'); return !!b && !b.dataset.before; }, null, { timeout: 6000 });
        const listsIn = async (from) => { for (const q of folAsks.slice(from)) await (await q.response()).finished(); await page.evaluate(() => new Promise((res) => { setTimeout(() => requestAnimationFrame(() => setTimeout(res, 100)), 50); })); };
        // In-place Collections redraw while Unfollow is in flight still removes the unfollowed tile, and the list that
        // redraw asked for (before the Unfollow, so the tile is in it) doesn't bring it back when it comes after it
        let sendWs = null;
        await context.routeWebSocket(/\/v1\/events/, (ws) => {
          sendWs = (msg) => ws.send(JSON.stringify(msg));
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        });
        await openFollowing();
        bmGate = new Promise((res) => { releaseBm = res; });
        await page.locator('[data-funfollow="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !!document.querySelector('[data-funfollow="0"][aria-busy="true"]'), null, { timeout: 3000 });
        let releaseFol; folGate = new Promise((res) => { releaseFol = res; });
        const asked = folAsks.length;
        await markUnfollow();
        sendWs({ type: 'library_changed', library_rev: 99 });
        await drawnAgain();
        check(await until(() => folAsks.length > asked), `${label}: the redraw asks for the followed collections again`);
        // The redrawn button keeps aria-busy and spins; tapping it again does not cancel focus return to #plnew
        const redrawnBusy = await page.evaluate(() => {
          const b = document.querySelector('[data-funfollow="0"]');
          return !!b && b.getAttribute('aria-busy') === 'true' && b.classList.contains('is-busy');
        });
        check(redrawnBusy, `${label}: redrawn Unfollow button keeps aria-busy across in-place Collections redraw`);
        await page.waitForFunction(() => !!document.querySelector('[data-funfollow="0"].is-spinning'), null, { timeout: 2000 }).catch(() => {});
        const redrawnSpinning = await page.evaluate(() => !!document.querySelector('[data-funfollow="0"].is-spinning'));
        check(redrawnSpinning, `${label}: redrawn Unfollow button spins across in-place Collections redraw`);
        await page.locator('[data-funfollow="0"]').click({ force: true });
        folGate = null;
        releaseBm();
        bmGate = null;
        await page.waitForFunction(() => !document.querySelector('[data-funfollow]'), null, { timeout: 3000 });
        releaseFol();
        // (that list is dropped and asked for once more; both have reached the page before the tiles are counted)
        check(await until(() => folAsks.length > asked + 1), `${label}: a list from before the Unfollow is asked for once more`);
        await listsIn(asked);
        const afterRedrawFocus = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || '');
        check((await page.locator('[data-funfollow]').count()) === 0 && afterRedrawFocus === 'plnew', `${label}: tapping redrawn Unfollow after in-place redraw keeps focus transition to #plnew (active=${afterRedrawFocus})`);

        // Tapping empty bar after in-place redraw while Unfollow is in flight does not pull focus to #plnew
        await openFollowing();
        bmGate = new Promise((res) => { releaseBm = res; });
        await page.locator('[data-funfollow="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !!document.querySelector('[data-funfollow="0"][aria-busy="true"]'), null, { timeout: 3000 });
        const asked2 = folAsks.length;
        await markUnfollow();
        sendWs({ type: 'library_changed', library_rev: 100 });
        await drawnAgain();
        check(await until(() => folAsks.length > asked2), `${label}: second in-place redraw asks for followed collections`);
        await listsIn(asked2);
        await page.mouse.click(2, pb.y + 10);
        releaseBm();
        bmGate = null;
        await page.waitForFunction(() => !document.querySelector('[data-funfollow]'), null, { timeout: 3000 });
        const awayAfterRedraw = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || '');
        check(awayAfterRedraw === 'BODY', `${label}: tapping empty margin after in-place redraw does not pull focus to #plnew (active=${awayAfterRedraw})`);

        // Failed Unfollow after in-place redraw restores focus to the redrawn [data-funfollow="0"]
        await openFollowing();
        bmFail = true; bmGate = new Promise((res) => { releaseBm = res; });
        await page.locator('[data-funfollow="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !!document.querySelector('[data-funfollow="0"][aria-busy="true"]'), null, { timeout: 3000 });
        const asked3 = folAsks.length;
        await markUnfollow();
        sendWs({ type: 'library_changed', library_rev: 101 });
        await drawnAgain();
        check(await until(() => folAsks.length > asked3), `${label}: failure-case in-place redraw asks for followed collections`);
        await listsIn(asked3);
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        releaseBm();
        bmGate = null; bmFail = false;
        await page.waitForFunction(() => /Not removed/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 });
        const failRedrawFocus = await page.evaluate(() => document.activeElement?.dataset?.funfollow || null);
        check(failRedrawFocus === '0', `${label}: failed Unfollow after in-place redraw restores focus to redrawn button (funfollow=${failRedrawFocus})`);

        // Collections left and opened again (no press: a click made by script, then Back) while an Unfollow runs that
        // fails: its button on the new visit doesn't take the focus
        await openFollowing();
        bmFail = true; bmGate = new Promise((res) => { releaseBm = res; });
        await page.locator('[data-funfollow="0"]').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !!document.querySelector('[data-funfollow="0"][aria-busy="true"]'), null, { timeout: 3000 });
        await page.evaluate(() => { document.querySelector('#bottomnav [data-bnav="home"]').click(); });
        await page.waitForFunction(() => location.pathname === '/' && !document.querySelector('[data-funfollow]'), null, { timeout: 6000 });
        await page.goBack();
        await page.waitForSelector('[data-funfollow="0"]');
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; if (document.activeElement) document.activeElement.blur(); });
        releaseBm();
        bmGate = null; bmFail = false;
        await page.waitForFunction(() => /Not removed/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 });
        const newVisit = await page.evaluate(() => ({ there: !!document.querySelector('[data-funfollow="0"]'), on: document.activeElement?.dataset?.funfollow ?? null }));
        check(newVisit.there && newVisit.on === null, `${label}: an Unfollow that fails after Collections was left and opened again takes no focus there (${JSON.stringify(newVisit)})`);

        // Unfollow succeeds after leaving Collections and coming back while DELETE is in flight:
        // Visit 2 updates to remove the tile cleanly without stealing focus, and a second tap on Visit 2 transfers focus cleanly.
        await openFollowing();
        let releaseLeaveOk;
        bmGate = new Promise((res) => { releaseLeaveOk = res; });
        await page.locator('[data-funfollow="0"]').click();
        await page.waitForFunction(() => !!document.querySelector('[data-funfollow="0"][aria-busy="true"]'), null, { timeout: 3000 });
        await page.evaluate(() => { document.querySelector('#bottomnav [data-bnav="home"]').click(); });
        await page.waitForFunction(() => location.pathname === '/' && !document.querySelector('[data-funfollow]'), null, { timeout: 6000 });
        await page.goBack();
        await page.waitForSelector('[data-funfollow="0"][aria-busy="true"]');
        await listsIn(0);
        await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
        releaseLeaveOk();
        bmGate = null;
        const vanishedVisit2 = await page.waitForFunction(() => !document.querySelector('[data-funfollow]'), null, { timeout: 4000 }).then(() => true, () => false);
        const focusVisit2 = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || '');
        check(vanishedVisit2 && focusVisit2 === 'BODY', `${label}: Unfollow answering after leaving and reopening Collections removes stale tile on Visit 2 without stealing focus (vanished=${vanishedVisit2}, active=${focusVisit2})`);

        await openFollowing();
        let releaseSecondTap;
        bmGate = new Promise((res) => { releaseSecondTap = res; });
        await page.locator('[data-funfollow="0"]').click();
        await page.waitForFunction(() => !!document.querySelector('[data-funfollow="0"][aria-busy="true"]'), null, { timeout: 3000 });
        await page.evaluate(() => { document.querySelector('#bottomnav [data-bnav="home"]').click(); });
        await page.waitForFunction(() => location.pathname === '/' && !document.querySelector('[data-funfollow]'), null, { timeout: 6000 });
        await page.goBack();
        await page.waitForSelector('[data-funfollow="0"][aria-busy="true"]');
        await listsIn(0);
        await page.locator('[data-funfollow="0"]').focus();
        await page.keyboard.press('Enter');
        releaseSecondTap();
        bmGate = null;
        await page.waitForFunction(() => !document.querySelector('[data-funfollow]'), null, { timeout: 4000 }).catch(() => false);
        const focusAfterRetap = await page.evaluate(() => document.activeElement?.id || '');
        check(focusAfterRetap === 'plnew', `${label}: focusing/pressing busy Unfollow on Visit 2 moves focus cleanly to #plnew (${focusAfterRetap})`);

        // Concurrent Unfollows [A, B, C, D, E]: finishing A before C keeps focus on busy C and lets C move focus to live neighbour D (not stale idx E)
        const many = ['A', 'B', 'C', 'D', 'E'].map((ch, k) => ({
          user: PK2,
          id: `${SHID.slice(0, -1)}${k + 1}`,
          link: `pubky://${PK2}/pub/social/v1/posts/${SHID.slice(0, -1)}${k + 1}`,
          name: `Gone Mix ${ch}`,
          items: 0,
          covers: [],
          gone: true,
        }));
        const [linkA, linkB, linkC, linkD] = many.map((x) => x.link);
        const uriGates = new Map();
        await context.unroute('**/v1/bookmarks*');
        await context.route('**/v1/bookmarks*', async (route) => {
          if (route.request().method() === 'DELETE') {
            const u = new URL(route.request().url()).searchParams.get('uri');
            const g = uriGates.get(u);
            if (g) await g.p;
            followed = followed.filter((x) => x.link !== u);
            return route.fulfill({ json: { ok: true } });
          }
          return route.continue();
        });
        followed = many;
        await fx.go(page, '/playlists');
        await page.waitForSelector(`[data-funfollow][data-link="${linkD}"]`);
        for (const u of [linkA, linkC]) {
          let rel;
          uriGates.set(u, { p: new Promise((res) => { rel = res; }), rel });
        }
        await page.locator(`[data-funfollow][data-link="${linkA}"]`).click();
        await page.waitForFunction((u) => document.querySelector(`[data-funfollow][data-link="${u}"]`)?.getAttribute('aria-busy') === 'true', linkA);
        await page.locator(`[data-funfollow][data-link="${linkC}"]`).focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction((u) => document.querySelector(`[data-funfollow][data-link="${u}"]`)?.getAttribute('aria-busy') === 'true', linkC);
        uriGates.get(linkA).rel();
        await page.waitForFunction((u) => !document.querySelector(`[data-funfollow][data-link="${u}"]`), linkA, { timeout: 4000 });
        const midFocus = await page.evaluate(() => ({
          link: document.activeElement?.dataset?.link || null,
          busy: document.activeElement?.getAttribute('aria-busy'),
          isUnfollow: document.activeElement?.hasAttribute('data-funfollow'),
        }));
        check(midFocus.link === linkC && midFocus.busy === 'true' && midFocus.isUnfollow, `${label}: concurrent Unfollow finishing sibling A keeps focus on busy C (${JSON.stringify(midFocus)})`);
        uriGates.get(linkC).rel();
        await page.waitForFunction((u) => !document.querySelector(`[data-funfollow][data-link="${u}"]`), linkC, { timeout: 4000 });
        const endFocus = await page.evaluate((b) => ({
          link: document.activeElement?.dataset?.link || null,
          hasB: !!document.querySelector(`[data-funfollow][data-link="${b}"]`),
          count: document.querySelectorAll('[data-funfollow]').length,
        }), linkB);
        check(endFocus.link === linkD && endFocus.hasB && endFocus.count === 3, `${label}: concurrent Unfollow C focuses live neighbour D without clobbering sibling B (${JSON.stringify(endFocus)})`);

        // Moving keyboard focus onto another control inside the same tile (e.g. its play button)
        // while its Unfollow request is in flight still advances focus to the next tile instead of body.
        const uncheckedPair = [0, 1].map((i) => ({
          user: PK2,
          id: `0035WKVKQDHR${i}`,
          link: `pubky://${PK2}/pub/social/v1/posts/0035WKVKQDHR${i}`,
          name: `Unchecked ${i}`,
          items: 2,
          covers: [],
          unchecked: true,
        }));
        const [uLink0, uLink1] = uncheckedPair.map((x) => x.link);
        let relU0;
        uriGates.set(uLink0, { p: new Promise((res) => { relU0 = res; }), rel: relU0 });
        followed = uncheckedPair;
        await fx.go(page, '/playlists');
        await page.waitForSelector(`[data-funfollow][data-link="${uLink1}"]`);
        await page.locator(`[data-funfollow][data-link="${uLink0}"]`).focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction((u) => document.querySelector(`[data-funfollow][data-link="${u}"]`)?.getAttribute('aria-busy') === 'true', uLink0);
        await page.keyboard.press('Shift+Tab');
        const movedInTile = await page.evaluate((u) => {
          const a = document.activeElement;
          return !!a && !a.hasAttribute('data-funfollow') && (a.dataset?.link === u || a.closest('[data-followed]')?.dataset?.link === u);
        }, uLink0);
        check(movedInTile, `${label}: Shift+Tab moves focus onto another control inside the unfollowed tile before DELETE finishes`);
        relU0();
        await page.waitForFunction((u) => !document.querySelector(`[data-followed][data-link="${u}"]`), uLink0, { timeout: 4000 });
        const sameTileFocus = await page.evaluate(() => ({
          tag: document.activeElement?.tagName || null,
          link: document.activeElement?.dataset?.link || null,
          isTile: document.activeElement?.hasAttribute('data-followed') || false,
        }));
        check(sameTileFocus.isTile && sameTileFocus.link === uLink1, `${label}: focus on another control in the unfollowed tile moves to next tile (${JSON.stringify(sameTileFocus)})`);
        await context.unroute('**/v1/bookmarks*');
        await context.unroute('**/v1/shared/following*');
      }
    }
    check(!state.errors.length, `${label}: no page errors`);
  } finally { await context.close(); }
}

async function checkSharedAndItem(browser, width, zoom, label, mobile = true) {
  const { page, context, state } = await fx.create(browser, width, { mobile, fixtures });
  try {
    if (mobile) await page.setViewportSize({ width, height: 780 });
    await fx.go(page, `/shared/${PK2}/${SHID}`);
    await page.waitForSelector('.eyebrow :is(code, #shauthor > span)');
    if (zoom > 1) { await textZoom(page, zoom); await sleep(250); }
    const whole = (k) => k.rects === 1 && !k.cut && !k.overflow && k.right <= k.heroRight + 0.5;
    const eb = await authorKey(page);
    check(whole(eb) && eb.lines <= (zoom > 1 ? 2 : 1), `${label} Shared: author key whole on ${zoom > 1 ? 'at most two lines' : 'one line'} inside the header (${JSON.stringify(eb)})`);
    const underlined = await page.evaluate(() => getComputedStyle(document.querySelector('#shauthor > span')).textDecorationLine.includes('underline'));
    check(underlined, `${label} Shared: author link (#shauthor > span) is underlined at rest`);
    await page.screenshot({ path: path.join(SHOTS, `shared-${label}.png`) });
    if (width <= 360) {
      const longKey = await authorKey(page, 'unshortenedkeyexample12345678901234567890');
      check(whole(longKey) && longKey.lines > 1, `${label} Shared: a key too long for a line goes on in the next one, whole and inside the header (${JSON.stringify(longKey)})`);
    }

    await fx.go(page, '/song/lib-1');
    await page.waitForSelector('#icollections [data-icoll]');
    if (zoom > 1) { await textZoom(page, zoom); await sleep(250); }
    await page.locator('#icollections').scrollIntoViewIfNeeded();
    await sleep(150);
    const ic = await page.evaluate(() => {
      const sec = document.querySelector('#icollections');
      const h3 = sec.querySelector('.section-head h3');
      const note = sec.querySelector('.section-head .muted');
      const row0 = sec.querySelector('[data-icoll="0"]');
      const row1 = sec.querySelector('[data-icoll="1"]');
      const name0 = row0.querySelector('.name');
      const pill = row0.querySelector('.pill.ok');
      const chev = row0.querySelector('.ic.right');
      const key1 = row1.querySelector('.sub .nowrap');
      const r0 = row0.getBoundingClientRect();
      const rp = pill.getBoundingClientRect();
      const rc = chev.getBoundingClientRect();
      const rh = h3.getBoundingClientRect();
      const rn = note.getBoundingClientRect();
      const h3Lh = parseFloat(getComputedStyle(h3).lineHeight) || rh.height;
      return {
        nameText: name0.textContent.trim(),
        pillInside: rp.right <= r0.right + 0.5 && rp.right <= rc.left + 0.5 && rp.right <= document.documentElement.clientWidth + 0.5 && rp.width >= 24,
        pillRect: { l: rp.left, r: rp.right, w: rp.width },
        rowRight: r0.right,
        chevLeft: rc.left,
        h3Lines: Math.round(rh.height / h3Lh),
        noteBelowOrBeside: rn.top >= rh.bottom - 1 ? Math.abs(rn.left - rh.left) < 2 : rn.left >= rh.right,
        key1Rects: key1 ? key1.getClientRects().length : 0,
        key1Inside: key1 ? key1.getBoundingClientRect().right <= row1.getBoundingClientRect().right + 0.5 : false,
        docOverflow: Math.max(...[document.documentElement, document.getElementById('main')].map((n) => n.scrollWidth - n.clientWidth)) > 0,
      };
    });
    check(/^My Public Ambient Mix With A Very Long Title\s*Yours$/.test(ic.nameText), `${label} In collections: row name keeps text and Yours label`);
    check(ic.pillInside, `${label} In collections: Yours pill stays visible inside row before chevron (${JSON.stringify(ic.pillRect)}, chevLeft=${ic.chevLeft.toFixed(1)}, rowRight=${ic.rowRight.toFixed(1)})`);
    check(ic.h3Lines === 1 && ic.noteBelowOrBeside, `${label} In collections: heading stays 1 line with aligned count (lines=${ic.h3Lines}, ok=${ic.noteBelowOrBeside})`);
    check(ic.key1Rects === 1 && ic.key1Inside, `${label} In collections: author key stays intact on 1 line inside row (rects=${ic.key1Rects})`);
    check(!ic.docOverflow, `${label} In collections: no horizontal overflow`);
    await page.screenshot({ path: path.join(SHOTS, `in-collections-${label}.png`) });

    await page.locator('#icollections [data-icoll="0"] > .ic:last-child').click();
    const moved = await page.waitForFunction((u) => location.pathname === u, `/shared/${PK1}/${SHID}`, { timeout: 4000 }).then(() => true, () => false);
    check(moved, `${label} In collections: tapping row chevron opens shared collection`);
    check(!state.errors.length, `${label}: no page errors`);
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  try {
    await checkPerson(browser, 360, { mobile: true, expect44: true }, '360-phone');
    await checkPerson(browser, 412, { mobile: true, android: true, expect44: true }, '412-android');
    await checkPerson(browser, 800, { mobile: false, touch: false, phoneShell: true, expect44: true }, '800-layout-phone');
    await checkPerson(browser, 1280, { mobile: false, touch: false, expect44: false }, '1280-desktop');

    await checkSharedAndItem(browser, 320, 1, '320-z100', true);
    await checkSharedAndItem(browser, 360, 2, '360-z200', true);
    await checkSharedAndItem(browser, 412, 1, '412-z100', true);
    await checkSharedAndItem(browser, 768, 1, '768-tablet', false);
    await checkSharedAndItem(browser, 1280, 1, '1280-desktop', false);
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
