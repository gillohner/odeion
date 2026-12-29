// My rating sits in the item page's top card (TASK-rating-in-hero-1112; owner: "move rating to top
// card"). Real candidate assets on the fixture origin (tools/ui-fixture.js), the node's /v1/reviews
// answered by a small in-test store; an album, a song and an artist at 360 and 412 (phone) and
// 768, 1024 and 1385 px:
//   * the stars, "N of 5" and the notes are inside .item-hero, directly under the action row, above
//     the songs; there is no #ireview section and only one rating row;
//   * unrated: empty stars under "My rating"; one click on a half star sends one PUT and shows it;
//   * long notes are clamped to three lines with More/Less; short notes have no More;
//   * the notes editor opens in the hero and saves; Cancel brings the notes back;
//   * nothing is wider than the screen;
//   * desktop and tablet: unrated, Add notes sits right after the stars (no empty "N of 5" space
//     between them); rated, "N of 5" sits between them and a different rating doesn't move Add notes.
//   node tools/ui-rating-hero.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'rating-hero-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg = null, timeout = 8000) => { const end = Date.now() + timeout; for (;;) { const v = await page.evaluate(fn, arg).catch(() => null); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

const LONG = 'Bought on vinyl in Austin after the show at the Continental Club. Side two is the one: the slow blues before the title song, then the long guitar outro. '.repeat(4).trim();
const songs = Array.from({ length: 8 }, (_, i) => ({ no: i + 1, title: `Song ${i + 1}`, artist: 'Calvin Russell', artist_id: 'lib-31', duration_ms: 200000 + i * 5000, uri: null, track_id: 100 + i, id: `lib-${100 + i}`, page: `lib-${100 + i}` }));
const base = { uri: null, source: 'library', source_id: '31', plays_from: { service: 'library', label: 'Your library' }, connect: [], reading: false, pending: false, albums: [], versions: [], also_on: [], open_on: [], related: [], concerts: [], about_pending: false, section: 'library', image: null, tags: [], about: [], about_text: null, image_credit: null };
const pages = {
  album: { ...base, kind: 'album', id: 'lib-7', target: { album_id: 7 }, title: 'Crossroad', artist: { name: 'Calvin Russell', id: 'lib-31' }, album: null, year: 1997, songs },
  song: { ...base, kind: 'song', id: 'lib-100', target: { track_id: 100 }, title: 'Song 1', artist: { name: 'Calvin Russell', id: 'lib-31' }, album: { title: 'Crossroad', id: 'lib-7' }, year: 1997, songs: [], albums: [{ id: 'lib-7', title: 'Crossroad', artist: 'Calvin Russell', year: 1997, image: null }] },
  artist: { ...base, kind: 'artist', id: 'lib-31', target: { artist_id: 31 }, title: 'Calvin Russell', artist: null, album: null, year: null, songs, albums: [{ id: 'lib-7', title: 'Crossroad', artist: 'Calvin Russell', year: 1997, image: null }] },
};
const fixtures = {};
for (const p of Object.values(pages)) { fixtures[`/item/${p.kind}/${p.id}`] = { body: p }; fixtures[`/item/${p.kind}/${p.id}/extras`] = { body: { collections: [], related: [], concerts: [], similar: [] } }; }
fixtures['/library/artists/31/similar'] = { body: { artists: [] } };
for (const s of songs) fixtures[`/library/tracks/${s.track_id}`] = { body: { ...fx.track, id: s.track_id, title: s.title } };

// One page with its own review store: GET answers what is saved, PUT and DELETE change it
const open = async (browser, w, key, review) => {
  const p = pages[key];
  const { page, context, state } = await fx.create(browser, w, { fixtures, touch: w < 1025 });
  const store = { review, puts: [], deletes: 0 };
  await page.route(/\/v1\/reviews(\?.*)?$/, (r) => {
    const m = r.request().method();
    if (m === 'PUT') { const b = JSON.parse(r.request().postData()); store.puts.push(b); store.review = { rating: b.rating, text: b.text || '' }; return r.fulfill({ json: {} }); }
    if (m === 'DELETE') { store.deletes++; store.review = null; return r.fulfill({ json: {} }); }
    return r.fulfill({ json: { reviews: store.review ? [store.review] : [] } });
  });
  await page.setViewportSize({ width: w, height: 900 });
  await fx.go(page, `/${p.kind}/${p.id}`); await page.waitForSelector('#main .item-hero'); await page.waitForSelector('#stars', { timeout: 8000 }).catch(() => {}); await sleep(400);
  return { page, context, state, store };
};
const layout = (page) => page.evaluate(() => {
  const q = (s) => document.querySelector(s); const box = (el) => (el ? el.getBoundingClientRect() : null);
  const hero = q('#main .item-hero'); const row = q('.reviewrow'); const acts = q('#main .item-hero .actions'); const music = q('#isongs') || q('#ialbums');
  const rb = box(row); const ab = box(acts); const mb = box(music); const hb = box(hero);
  return {
    inHero: !!(hero && q('#stars') && hero.contains(q('#stars')) && hero.contains(q('#ratingval')) && hero.contains(q('#notesbtn')) && hero.contains(q('#notesedit'))),
    section: !!q('#ireview'), rows: document.querySelectorAll('.reviewrow').length, stars: document.querySelectorAll('#stars').length,
    afterActions: !!(row && acts && acts.nextElementSibling === row), under: rb && ab ? Math.round(rb.top - ab.bottom) : null,
    aboveMusic: rb && mb ? rb.bottom <= mb.top + 1 : null, insideHero: rb && hb ? rb.bottom <= hb.bottom + 1 && rb.left >= hb.left - 1 && rb.right <= hb.right + 1 : null,
    wide: document.documentElement.scrollWidth - innerWidth, rowRight: rb ? Math.round(rb.right) : null, vw: innerWidth,
    label: row ? row.querySelector('.eyebrow').textContent : null, val: q('#ratingval') ? q('#ratingval').textContent : null,
    fills: [...document.querySelectorAll('#stars .star')].map((x) => x.className.replace('star ', '')).join(','),
    half: Math.min(...[...document.querySelectorAll('#stars .half')].map((b) => b.getBoundingClientRect().width)),
    // Add notes: how far right of the stars it starts, whether it is on the stars' line, and where "N of 5" ends
    notes: (() => { const s = box(q('#stars')); const b = box(q('#notesbtn')); const v = q('#ratingval'); const vb = v && v.getClientRects().length ? box(v) : null;
      return s && b && !q('#notesbtn').hidden ? { gap: Math.round(b.left - s.right), left: Math.round(b.left), sameLine: Math.abs((b.top + b.bottom) / 2 - (s.top + s.bottom) / 2) < 8, valRight: vb ? Math.round(vb.right) : null } : null; })(),
  };
});

(async () => {
  const browser = await chromium.launch();
  for (const w of [360, 412, 768, 1024, 1385]) {
    const desk = w >= 600;
    for (const key of ['album', 'song', 'artist']) {
      const at = `${key} at ${w}`; let ratedLeft = null;
      // ---- unrated: where the row is, then one click rates ----
      {
        const { page, context, state, store } = await open(browser, w, key, null);
        const r = await layout(page);
        check(r.inHero && !r.section && r.rows === 1 && r.stars === 1, `${at}: the rating is in the top card, once, and #ireview is gone (in hero ${r.inHero}, #ireview ${r.section}, rows ${r.rows})`);
        check(r.afterActions && r.under != null && r.under >= 0 && r.under <= 24 && r.insideHero, `${at}: directly under the action row (${r.under} px below it)`);
        if (r.aboveMusic != null) check(r.aboveMusic, `${at}: above the songs and albums`);
        check(r.wide <= 0 && r.rowRight <= r.vw, `${at}: nothing wider than the screen (page ${r.wide}, row ends at ${r.rowRight} of ${r.vw})`);
        check(r.label === 'My rating' && r.val === '' && r.fills === 'f0,f0,f0,f0,f0', `${at}: unrated shows empty stars under "My rating" (${r.fills}, "${r.val}")`);
        check(r.half >= 12, `${at}: half-star targets keep their size (${r.half} px)`);
        if (desk) check(r.notes && r.notes.sameLine && r.notes.gap >= 0 && r.notes.gap <= 12 && r.notes.valRight == null, `${at}: unrated, Add notes sits right after the stars (${r.notes ? `${r.notes.gap} px, same line ${r.notes.sameLine}, "N of 5" ${r.notes.valRight == null ? 'takes no room' : 'takes room'}` : 'missing'})`);
        if (key === 'album') await page.screenshot({ path: path.join(SHOTS, `album-unrated-${w}.png`) });
        if (r.stars) {
          await page.click('[data-rate="7"]');
          const shown = await until(page, () => (document.querySelector('#ratingval') || {}).textContent === '3½ of 5');
          await sleep(300);
          const r2 = await layout(page);
          check(!!shown && store.puts.length === 1 && store.puts[0].rating === 7 && r2.fills === 'f2,f2,f2,f1,f0' && r2.inHero, `${at}: one click saves 3½ once and the hero shows it (${store.puts.length} PUT, ${r2.fills})`);
          if (desk) { check(r2.notes && r2.notes.sameLine && r2.notes.valRight != null && r2.notes.left >= r2.notes.valRight, `${at}: rated, "3½ of 5" sits between the stars and Add notes (${r2.notes ? `"N of 5" ends at ${r2.notes.valRight}, Add notes at ${r2.notes.left}` : 'missing'})`); ratedLeft = r2.notes ? r2.notes.left : null; }
          // The same value again clears it
          await page.click('[data-rate="7"]');
          // (the pointer still rests on the star, whose hover preview fills it: the saved value is the text)
          const cleared = await until(page, () => (document.querySelector('#ratingval') || {}).textContent === '');
          check(!!cleared && store.deletes === 1, `${at}: the same star again clears the rating (${store.deletes} DELETE)`);
        }
        check(!state.errors.length, `${at}: no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
        await context.close();
      }
      // ---- rated with long notes: clamped with More, the editor opens in the hero ----
      {
        const { page, context, state, store } = await open(browser, w, key, { rating: 9, text: LONG });
        const n = () => page.evaluate(() => {
          const q = (s) => document.querySelector(s); const hero = q('#main .item-hero'); const notes = q('#notes'); const more = q('#notesmore'); const ed = q('#notesedit');
          const lh = notes ? parseFloat(getComputedStyle(notes).lineHeight) || 24 : 0;
          return { inHero: !!(notes && hero.contains(notes) && hero.contains(ed)), lines: notes && !notes.hidden ? Math.round(notes.clientHeight / lh) : 0, cut: notes ? notes.scrollHeight > notes.clientHeight + 2 : null,
            more: more ? { hidden: more.hidden, text: more.textContent, open: more.getAttribute('aria-expanded'), inHero: hero.contains(more) } : null, notesHidden: notes ? notes.hidden || !notes.getClientRects().length : null,
            editor: ed ? !ed.hidden : null, text: q('#notestext') ? q('#notestext').value : null, btn: q('#notesbtn').textContent, btnHidden: q('#notesbtn').hidden, heroH: Math.round(hero.getBoundingClientRect().height), wide: document.documentElement.scrollWidth - innerWidth, val: q('#ratingval').textContent };
        });
        const a = await n();
        check(a.inHero && a.val === '4½ of 5' && a.btn === 'Edit notes', `${at}: saved notes and the rating are in the top card ("${a.val}", ${a.btn})`);
        check(a.lines <= 3 && a.cut && a.more && !a.more.hidden && a.more.text === 'More' && a.more.open === 'false' && a.more.inHero, `${at}: long notes are clamped to three lines with More (${a.lines} lines)`);
        check(a.wide <= 0, `${at}: long notes don't widen the page (${a.wide})`);
        if (desk) { const l = await layout(page); check(l.notes && ratedLeft != null && l.notes.left === ratedLeft, `${at}: a different rating (4½ for 3½) doesn't move Edit notes (${l.notes ? l.notes.left : 'missing'} px, was ${ratedLeft})`); }
        await page.screenshot({ path: path.join(SHOTS, `${key}-notes-${w}.png`) });
        await page.click('#notesmore'); const b = await n();
        check(b.lines > 3 && !b.cut && b.more.text === 'Less' && b.more.open === 'true' && b.heroH > a.heroH, `${at}: More shows all the notes (${b.lines} lines) and says Less`);
        await page.click('#notesmore'); const c = await n();
        check(c.lines <= 3 && c.more.text === 'More' && c.heroH === a.heroH, `${at}: Less clamps them again`);
        if (!desk && key === 'song') {
          const measureMore = () => page.evaluate(() => {
            const el = document.querySelector('#notesmore');
            el.scrollIntoView({ block: 'center', behavior: 'instant' });
            const r = el.getBoundingClientRect(); const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
            const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === el || el.contains(h)); };
            const out = (sx, sy) => { let d = 0; while (d < 40 && on(cx + sx * (d + 0.5), cy + sy * (d + 0.5))) d += 0.5; return d; };
            const nb = document.querySelector('#notesbtn').getBoundingClientRect();
            const nHit = document.elementFromPoint(nb.left + nb.width / 2, nb.bottom - 1);
            return { w: out(-1, 0) + out(1, 0), h: out(0, -1) + out(0, 1), boxH: r.height, below: { x: cx, y: r.bottom + 8 }, notesBtnOwn: !!nHit && !!nHit.closest('#notesbtn') };
          });
          const reach = await measureMore();
          check(reach.w >= 44 && reach.h >= 44 && reach.boxH <= 24 && reach.notesBtnOwn, `${at}: More is a 44 px tap (${reach.w.toFixed(1)}×${reach.h.toFixed(1)}, drawn ${reach.boxH.toFixed(1)} px) without stealing Edit notes`);
          await page.touchscreen.tap(reach.below.x, reach.below.y); await sleep(150);
          const tapped = await n();
          check(tapped.lines > 3 && tapped.more.text === 'Less', `${at}: a tap just under More shows all the notes`);
          const lessReach = await measureMore();
          check(lessReach.w >= 44 && lessReach.h >= 44 && lessReach.boxH <= 24, `${at}: Less is a 44 px tap (${lessReach.w.toFixed(1)}×${lessReach.h.toFixed(1)}, drawn ${lessReach.boxH.toFixed(1)} px)`);
          await page.touchscreen.tap(lessReach.below.x, lessReach.below.y); await sleep(150);
          const collapsed = await n();
          check(collapsed.lines <= 3 && collapsed.more.text === 'More', `${at}: a tap just under Less clamps the notes again`);
        }
        await page.click('#notesbtn'); const d = await n();
        check(d.editor && d.notesHidden && d.more.hidden && d.btnHidden && d.text === LONG && d.wide <= 0, `${at}: the notes editor opens in the top card with the saved text`);
        if (key === 'album') await page.screenshot({ path: path.join(SHOTS, `album-editor-${w}.png`) });
        await page.click('#notescancel'); const e = await n();
        check(!e.editor && !e.notesHidden && !e.more.hidden && !e.btnHidden && e.lines <= 3, `${at}: Cancel brings the clamped notes and More back`);
        await page.click('#notesbtn'); await page.fill('#notestext', 'Short note'); await page.click('#notessave');
        const saved = await until(page, () => (document.querySelector('#notes') || {}).textContent === 'Short note');
        await sleep(300); const f = await n();
        check(!!saved && store.puts.length === 1 && store.puts[0].text === 'Short note' && store.puts[0].rating === 9 && f.inHero, `${at}: Save keeps the rating and saves the notes once (${store.puts.length} PUT)`);
        check(f.more && f.more.hidden && !f.cut, `${at}: short notes have no More`);
        check(!state.errors.length, `${at}: no page errors with notes${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
        await context.close();
      }
    }
  }
  // A listener's page has no rating row (as before)
  {
    const l = await fx.create(browser, 1385, { fixtures, role: 'listener' });
    await fx.go(l.page, '/album/lib-7'); await l.page.waitForSelector('#main .item-hero'); await sleep(600);
    const none = await l.page.evaluate(() => !document.querySelector('.reviewrow') && !document.querySelector('#ireview'));
    check(none && !l.state.hits.some((h) => h.v === '/reviews'), 'a listener gets no rating row and no /reviews request');
    await l.context.close();
  }
  // With a comment being typed, one star saved and a second still on its way, a redraw that read the
  // rating before the first one was saved keeps the saved star's; after a save that failed it shows the node's.
  {
    const albumWithComments = { ...pages.album, link: 'https://musicbrainz.org/release/0b8a1a4e-1d9c-4c47-b4e0-6a1b3c1e9d07' };
    const cFixtures = { ...fixtures, '/item/album/lib-7': { body: albumWithComments }, '/pubky': { body: { user: { key: 'pk1', name: 'Owner' } } } };
    const { page, context, state } = await fx.create(browser, 1385, { fixtures: cFixtures });
    let holdGet = null; let getHeld = null; let getHits = 0;
    let holdPut = null; let putHeld = null; let failPut = false;
    let saved = null;
    await page.route(/\/v1\/comments(\?.*)?$/, (r) => r.fulfill({ json: { comments: [] } }));
    await page.route(/\/v1\/reviews(\?.*)?$/, async (r) => {
      const m = r.request().method();
      if (m === 'GET') {
        getHits++;
        if (getHits === 2 && holdGet) {
          const snap = saved ? [saved] : [];
          await holdGet;
          return r.fulfill({ json: { reviews: snap } });
        }
        return r.fulfill({ json: { reviews: saved ? [saved] : [] } });
      }
      if (m === 'PUT') {
        const b = JSON.parse(r.request().postData());
        if (failPut) return r.fulfill({ status: 500, json: { error: 'save failed' } });
        if (holdPut) await holdPut;
        saved = { rating: b.rating, text: b.text || '' };
        return r.fulfill({ json: {} });
      }
      return r.fulfill({ json: {} });
    });
    await page.route(/\/v1\/favourites$/, (r) => r.fulfill({ json: { ok: true } }));
    await fx.go(page, '/album/lib-7');
    await page.waitForSelector('#stars');
    await page.waitForSelector('.comment-form textarea');
    await page.fill('.comment-form textarea', 'Draft comment');
    holdGet = new Promise((res) => { getHeld = res; });
    await page.click('#ifav'); // starts earlier redraw D1 while GET /reviews is held
    for (let i = 0; i < 400 && getHits < 2; i++) await sleep(20);
    const held1 = getHits >= 2; // (the redraw has asked, before anything is saved)
    // Star 1 saves while D1 is still reading
    await page.click('[data-rate="6"]');
    const firstSaved = await until(page, () => (document.querySelector('#ratingval') || {}).textContent === '3 of 5');
    // Star 2 starts and stays in flight (kept.n > 0) while D1 finishes
    holdPut = new Promise((res) => { putHeld = res; });
    const putAsked = page.waitForRequest((r) => r.method() === 'PUT' && /\/v1\/reviews/.test(r.url()), { timeout: 8000 }).then(() => true, () => false);
    await page.click('[data-rate="8"]');
    const second = await putAsked;
    await page.evaluate(() => { document.querySelector('#stars').dataset.before = '1'; });
    getHeld();
    const anew1 = await until(page, () => !!document.querySelector('#stars:not([data-before])'));
    await page.mouse.move(0, 0);
    const duringInflight = await page.evaluate(() => ({
      val: (document.querySelector('#ratingval') || {}).textContent || '',
      fills: [...document.querySelectorAll('#stars .star')].map((x) => x.className.replace('star ', '')).join(','),
      pressed: [...document.querySelectorAll('#stars [aria-pressed="true"]')].map((b) => b.dataset.rate).join(','),
    }));
    check(held1 && !!firstSaved && second && !!anew1 && duringInflight.val === '3 of 5' && duringInflight.fills === 'f2,f2,f2,f0,f0' && duringInflight.pressed === '6', `comment typing + in-flight second star keeps saved rating across earlier redraw (${JSON.stringify(duringInflight)})`);
    putHeld();
    await page.fill('.comment-form textarea', '');
    await page.locator('.comment-form textarea').blur();
    await until(page, () => (document.querySelector('#ratingval') || {}).textContent === '4 of 5');
    await context.close();

    // A save that failed: the redraw that was on its way shows the node's rating (3 of 5, not 2 of 5)
    saved = { rating: 4, text: '' }; getHits = 0; holdGet = null; holdPut = null;
    const r2 = await fx.create(browser, 1385, { fixtures: cFixtures });
    await r2.page.route(/\/v1\/comments(\?.*)?$/, (r) => r.fulfill({ json: { comments: [] } }));
    await r2.page.route(/\/v1\/reviews(\?.*)?$/, async (r) => {
      const m = r.request().method();
      if (m === 'GET') {
        getHits++;
        if (getHits === 2 && holdGet) {
          const snap = saved ? [saved] : [];
          await holdGet;
          return r.fulfill({ json: { reviews: snap } });
        }
        return r.fulfill({ json: { reviews: saved ? [saved] : [] } });
      }
      if (m === 'PUT') {
        if (failPut) return r.fulfill({ status: 500, json: { error: 'save failed' } });
        const b = JSON.parse(r.request().postData());
        saved = { rating: b.rating, text: b.text || '' };
        return r.fulfill({ json: {} });
      }
      return r.fulfill({ json: {} });
    });
    await r2.page.route(/\/v1\/favourites$/, (r) => r.fulfill({ json: { ok: true } }));
    await fx.go(r2.page, '/album/lib-7');
    await r2.page.waitForSelector('#stars');
    holdGet = new Promise((res) => { getHeld = res; });
    failPut = true;
    saved = { rating: 6, text: '' };
    await r2.page.click('#ifav');
    for (let i = 0; i < 400 && getHits < 2; i++) await sleep(20);
    const held2 = getHits >= 2;
    await r2.page.click('[data-rate="10"]');
    const failSaid = await until(r2.page, () => /save failed/.test((document.querySelector('.toast') || {}).textContent || ''));
    await r2.page.evaluate(() => { document.querySelector('#stars').dataset.before = '1'; });
    getHeld();
    const anew2 = await until(r2.page, () => !!document.querySelector('#stars:not([data-before])'));
    const afterFail = await r2.page.evaluate(() => (document.querySelector('#ratingval') || {}).textContent || '');
    check(held2 && !!failSaid && !!anew2 && afterFail === '3 of 5', `a star that couldn't be saved: the redraw on its way shows the node's rating (${JSON.stringify(afterFail)}, ${!!failSaid}, ${!!anew2})`);
    check(!r2.state.errors.length, `failed-save by check: no page errors (${r2.state.errors.join('; ')})`);
    await r2.context.close();

    // An older GET /reviews that lands after notes were saved keeps the saved notes text, #notesbtn label,
    // #notestext value, and Cancel reset value (adding notes from none, updating existing notes, and clearing notes).
    saved = null; getHits = 0; holdGet = null; holdPut = null; failPut = false;
    let holdItem = null; let itemHeld = null; let itemHits = 0;
    const r3 = await fx.create(browser, 1385, { fixtures: cFixtures });
    await r3.page.route(/\/v1\/comments(\?.*)?$/, (r) => r.fulfill({ json: { comments: [] } }));
    await r3.page.route(/\/v1\/item\/album\/lib-7$/, async (r) => {
      itemHits++;
      if (holdItem) await holdItem;
      return r.fulfill({ json: albumWithComments });
    });
    await r3.page.route(/\/v1\/reviews(\?.*)?$/, async (r) => {
      const m = r.request().method();
      if (m === 'GET') {
        getHits++;
        if (holdGet) {
          const snap = saved ? [{ ...saved }] : [];
          await holdGet;
          return r.fulfill({ json: { reviews: snap } });
        }
        return r.fulfill({ json: { reviews: saved ? [saved] : [] } });
      }
      if (m === 'PUT') {
        const b = JSON.parse(r.request().postData());
        if (holdPut) await holdPut;
        saved = { rating: b.rating, text: b.text || '' };
        return r.fulfill({ json: {} });
      }
      if (m === 'DELETE') {
        if (holdPut) await holdPut;
        saved = null;
        return r.fulfill({ json: {} });
      }
      return r.fulfill({ json: {} });
    });
    const runOlderNotesCase = async (label, nextNote, wantBtn, wantHasNotes) => {
      // Hold PUT / DELETE /reviews, save note, navigate away and immediately back to /album/lib-7 while its GET /reviews (D1)
      // snapshots the older review state, then release PUT/DELETE and D1's GET /reviews while holding D2's follow-up /item read
      // so we inspect D1's rendered DOM directly (readSeq < kept.savedSeq).
      holdPut = new Promise((res) => { putHeld = res; });
      await r3.page.click('#notesbtn');
      await r3.page.fill('#notestext', nextNote);
      const putAsked = r3.page.waitForRequest((req) => (req.method() === 'PUT' || req.method() === 'DELETE') && /\/v1\/reviews/.test(req.url()), { timeout: 5000 }).then(() => true, () => false);
      await r3.page.click('#notessave');
      await putAsked;
      await r3.page.evaluate(() => { history.pushState(null, '', '/tracks'); dispatchEvent(new PopStateEvent('popstate', { state: null })); });
      await r3.page.waitForSelector('#tracklist', { timeout: 5000 });
      const getCount0 = getHits;
      holdGet = new Promise((res) => { getHeld = res; });
      await r3.page.evaluate(() => { history.pushState(null, '', '/album/lib-7'); dispatchEvent(new PopStateEvent('popstate', { state: null })); });
      for (let i = 0; i < 400 && getHits <= getCount0; i++) await sleep(20);
      holdItem = new Promise((res) => { itemHeld = res; });
      // Clear any previous "Review saved" toast before releasing PUT/DELETE so until() waits for this save's handler.
      await r3.page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      putHeld(); holdPut = null;
      await until(r3.page, () => /Review saved/.test((document.querySelector('#toast') || {}).textContent || ''));
      holdGet = null;
      getHeld();
      await r3.page.waitForSelector('#stars', { timeout: 5000 });
      const got = await r3.page.evaluate(() => ({
        btn: (document.querySelector('#notesbtn') || {}).textContent || '',
        hasNotes: !!document.querySelector('#notes'),
        notes: (document.querySelector('#notes') || {}).textContent || '',
        ta: (document.querySelector('#notestext') || {}).value || '',
      }));
      // Verify Cancel also restores the saved note text
      await r3.page.click('#notesbtn');
      await r3.page.fill('#notestext', 'Discarded draft');
      await r3.page.click('#notescancel');
      const afterCancel = await r3.page.evaluate(() => ({
        notes: (document.querySelector('#notes') || {}).textContent || '',
        ta: (document.querySelector('#notestext') || {}).value || '',
      }));
      await r3.page.evaluate(() => { const s = document.querySelector('#stars'); if (s) s.dataset.d2 = '1'; });
      const getCountBeforeD2 = getHits;
      holdItem = null;
      itemHeld();
      await r3.page.waitForSelector('#stars:not([data-d2])', { timeout: 5000 });
      for (let i = 0; i < 100 && getHits <= getCountBeforeD2; i++) await sleep(20);
      check(got.btn === wantBtn && got.hasNotes === wantHasNotes && got.notes === nextNote.trim() && got.ta === nextNote.trim() && afterCancel.notes === nextNote.trim() && afterCancel.ta === nextNote.trim(), `older GET /reviews after ${label} keeps saved notes (${JSON.stringify({ got, afterCancel })})`);
    };
    await fx.go(r3.page, '/album/lib-7');
    await r3.page.waitForSelector('#stars');
    await runOlderNotesCase('adding first note', 'First saved note', 'Edit notes', true);
    await runOlderNotesCase('updating notes', 'Updated saved note', 'Edit notes', true);
    await runOlderNotesCase('clearing notes', '', 'Add notes', false);
    check(!r3.state.errors.length, `older-review-notes check: no page errors (${r3.state.errors.join('; ')})`);
    await r3.context.close();
  }
  await browser.close();
  console.log(failed ? `${failed} failed` : 'all passed'); console.log(`screenshots: ${SHOTS}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
