// The tag page's picked tags can always be removed, and a page holds at most 3 of them
// (TASK-tag-page-remove-tags-1112; owner: "allow removing tags being looked for"). Real candidate
// assets on the fixture origin (tools/ui-fixture.js), /v1/home/tag answered here; at 360, 390 and 1440 px:
//   * two tags and an error from Pubky: both chips with their ×, also while the answer is still out;
//     × re-renders with the one tag left, a tap on a chip keeps only that tag;
//   * one tag: no picked row, "Also tagged" adds;
//   * three tags: no "Also tagged" chips, whatever the node lists;
//   * four tags (an old link): nothing is asked, the chips and one line are shown, × leads to a page that asks;
//   * Pubky didn't answer: Try again asks again in place (placeholder, picked tags kept), fails again with a
//     new Try again, or draws the answer and its Also tagged; a late answer for a page left draws nothing;
//   * chips wrap: nothing is wider than the screen;
//   * a page of several kinds (and a Home row's See all) names each kind above its rows; one kind, or a Home row, names none;
//   * a slow poll answer from before a Try again never draws over Try again's answer, and its polls stop; while Try again
//     has no answer yet, the poll's still draws (no empty page if Try again never answers);
//   * keyboard: after × (Enter) focus is on the next × (the one before for the last), on the heading
//     once one tag is left; after Enter on a picked tag, on the heading; never back on the page.
//   node tools/ui-tag-page.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'tag-page-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (page, fn, arg = null, timeout = 8000) => { const end = Date.now() + timeout; for (;;) { const v = await page.evaluate(fn, arg).catch(() => null); if (v) return v; if (Date.now() > end) return null; await sleep(50); } };

const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

const PINAKES = 'bad request: tags allows at most 5 labels, or 3 with match=all; each is 1–128 bytes';
const item = (t) => ({ kind: 'other', title: t, name: t, description: 'A fixture page', site: 'example.com', uri: `https://example.com/${encodeURIComponent(t)}` });
const CO = [['live', 4], ['a-rather-long-tag-label-that-has-to-wrap', 3], ['track', 2], ['dracula', 2]];

// One page; `answer(labels)` gives { status, body, wait, hold } for a /home/tag request, each of which is counted.
// `until`: the answer waits for that promise. `hold`: the answer waits until the test calls release() (at most 10 s), so "still loading" is read before it
// arrives however slow the page load is (a fixed wait raced a slow CI runner's first page).
const open = async (browser, w, url, answer) => {
  const { page, context, state } = await fx.create(browser, w, { touch: w < 1025 });
  const asked = [];
  let release; const gate = new Promise((r) => { release = r; });
  await context.route('**/v1/home/tag?*', async (r) => {
    const labels = new URL(r.request().url()).searchParams.get('labels'); asked.push(labels);
    const a = answer(labels.split(','));
    if (a.hold) await Promise.race([gate, sleep(10000)]);
    if (a.until) await Promise.race([a.until, sleep(10000)]);
    if (a.wait) await sleep(a.wait);
    r.fulfill({ status: a.status || 200, contentType: 'application/json', body: JSON.stringify(a.body) }).catch(() => {});
  });
  await page.setViewportSize({ width: w, height: 900 });
  await fx.go(page, url); await page.waitForSelector('#tagbody');
  return { page, context, state, asked, release };
};
const read = (page) => page.evaluate(() => {
  const q = (s) => document.querySelector(s); const all = (s) => [...document.querySelectorAll(s)];
  const picked = q('#tagpicked'); const body = q('#tagbody');
  return {
    solo: all('[data-tag-solo]').map((b) => b.dataset.tagSolo), del: all('[data-tag-rm]').map((b) => b.dataset.tagRm), add: all('[data-tag-add]').map((b) => b.dataset.tagAdd),
    delNames: all('[data-tag-rm]').map((b) => b.getAttribute('aria-label')), pickedRow: !!picked, pickedAbove: picked && body ? picked.getBoundingClientRect().bottom <= body.getBoundingClientRect().top + 1 : null,
    body: body ? body.innerText.trim() : null, loading: !!q('#tagbody .skeleton'), head: (q('#main h1, #main .page-head h2') || {}).textContent || '',
    wide: document.documentElement.scrollWidth - innerWidth, right: Math.max(0, ...all('#tagpicked .ptag, #tagcotags .ptag').map((c) => Math.round(c.getBoundingClientRect().right))), vw: innerWidth,
    path: decodeURIComponent(location.pathname),
  };
});
const fits = (r) => r.wide <= 0 && r.right <= r.vw;

(async () => {
  const browser = await chromium.launch({ args: ZOOM_ARGS });
  for (const w of [360, 390, 768, 1440]) {
    // ---- two tags, Pubky answers with an error ----
    {
      const { page, context, state, asked, release } = await open(browser, w, '/tag/apple-music,dracula', (l) => (l.length > 1 ? { status: 502, body: { error: PINAKES }, hold: true } : { body: { items: [item('On dracula')], tags: [] } }));
      const early = await read(page); release();
      check(early.loading && early.solo.join() === 'apple-music,dracula' && early.del.join() === 'apple-music,dracula', `${w}: two tags, still loading: both chips with × are there (${early.del.join()})`);
      await until(page, () => /Pubky did not answer/.test(document.querySelector('#tagbody').textContent));
      const r = await read(page);
      check(/Pubky did not answer/.test(r.body) && r.pickedRow && r.del.join() === 'apple-music,dracula' && r.pickedAbove, `${w}: two tags and an error: both can be removed, above the message (${r.del.join()})`);
      check(r.delNames.join() === 'Remove apple-music,Remove dracula' && !r.add.length, `${w}: each × is named after its tag (${r.delNames.join()})`);
      check(fits(r), `${w}: nothing wider than the screen with the error (${r.wide})`);
      await page.screenshot({ path: path.join(SHOTS, `two-tags-error-${w}.png`) });
      await page.click('[data-tag-rm="apple-music"]');
      await until(page, () => /On dracula/.test(document.querySelector('#tagbody').textContent));
      const one = await read(page);
      check(one.path === '/tag/dracula' && !one.pickedRow && !one.del.length && /On dracula/.test(one.body) && asked[asked.length - 1] === 'dracula', `${w}: × re-renders with the one tag left (${one.path}, asked ${asked[asked.length - 1]})`);
      check(!state.errors.length, `${w}: no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
      await context.close();
    }
    // ---- one, two and three tags with co-tags: adding stops at three ----
    {
      const { page, context, asked } = await open(browser, w, '/tag/music', (l) => ({ body: { items: [item('On ' + l.join(' and '))], tags: [...l.map((x) => [x, 9]), ...CO] } }));
      await page.waitForSelector('[data-tag-add]');
      const a = await read(page);
      check(!a.pickedRow && a.add.length === 4 && fits(a), `${w}: one tag: no picked row, Also tagged adds (${a.add.length} chips, page ${a.wide})`);
      await page.click('[data-tag-add="live"]'); await until(page, () => location.pathname.endsWith('music,live') && document.querySelector('[data-tag-add]'));
      const b = await read(page);
      check(b.pickedRow && b.del.join() === 'music,live' && b.add.length === 3 && !b.add.includes('live') && fits(b), `${w}: two tags: both removable, Also tagged still adds (${b.add.length} chips)`);
      await page.click('[data-tag-add="track"]'); await until(page, () => location.pathname.endsWith('music,live,track') && /On music and live and track/.test(document.querySelector('#tagbody').textContent));
      const c = await read(page);
      check(c.del.join() === 'music,live,track' && !c.add.length && /On music and live and track/.test(c.body) && fits(c), `${w}: three tags: all removable, no chips that add a fourth (${c.add.length})`);
      await page.screenshot({ path: path.join(SHOTS, `three-tags-${w}.png`) });
      // A tap on a chip keeps only that tag
      await page.click('[data-tag-solo="live"]'); await until(page, () => location.pathname.endsWith('/tag/live') && document.querySelector('[data-tag-add]'));
      const d = await read(page);
      check(d.path === '/tag/live' && !d.pickedRow && asked[asked.length - 1] === 'live', `${w}: a tap on a picked tag keeps only that one (${d.path})`);
      await context.close();
    }
    // ---- four tags (the owner's link): not asked; one can be removed ----
    {
      const { page, context, state, asked } = await open(browser, w, '/tag/apple-music,dracula,music,track', (l) => (l.length > 3 ? { status: 502, body: { error: PINAKES } } : { body: { items: [item('On three tags')], tags: CO } }));
      await sleep(700);
      const r = await read(page);
      check(asked.length === 0, `${w}: four tags: /home/tag is not asked (${asked.length} requests)`);
      check(r.del.join() === 'apple-music,dracula,music,track' && r.pickedAbove && r.body === 'A tag page matches up to 3 tags.' && !r.loading && !/Pubky did not answer/.test(r.body), `${w}: four tags: all four can be removed, with one line ("${r.body}")`);
      check(fits(r), `${w}: four chips wrap, nothing wider than the screen (page ${r.wide}, chips end at ${r.right} of ${r.vw})`);
      await page.screenshot({ path: path.join(SHOTS, `four-tags-${w}.png`) });
      await page.click('[data-tag-rm="music"]'); await until(page, () => /On three tags/.test(document.querySelector('#tagbody').textContent));
      const t = await read(page);
      check(t.path === '/tag/apple-music,dracula,track' && asked.join('|') === 'apple-music,dracula,track' && t.del.length === 3 && !t.add.length, `${w}: removing one asks for the three left (${asked.join('|')})`);
      check(!state.errors.length, `${w}: no page errors with four tags${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
      await context.close();
    }
    // ---- empty-after-cleanTag route (/tag/%23): nothing is asked, shows Tags + No tag chosen + Open Your tags ----
    {
      const { page, context, state, asked } = await open(browser, w, '/tag/%23', () => ({ body: { items: [], tags: [] } }));
      await sleep(300);
      const r = await read(page);
      const title = await page.title();
      const emptyBtn = await page.locator('#tagbody .empty > .btn').textContent().catch(() => null);
      check(asked.length === 0 && r.head === 'Tags' && title === 'Tags · Odeion' && /No tag chosen/.test(r.body) && emptyBtn === 'Open Your tags', `${w}: /tag/%23 asks nothing and shows Tags + No tag chosen (${asked.length} asked, head=${JSON.stringify(r.head)}, title=${JSON.stringify(title)}, btn=${JSON.stringify(emptyBtn)})`);
      check(fits(r), `${w}: /tag/%23 fits on screen (${r.wide})`);
      await page.screenshot({ path: path.join(SHOTS, `tag-empty-${w}.png`) });
      if (emptyBtn) {
        await page.click('#tagbody .empty > .btn');
        const wentTags = await until(page, () => location.pathname === '/tags', null, 4000);
        const backText = wentTags ? (await page.locator('[data-back]').first().textContent().catch(() => '')).trim() : '';
        check(!!wentTags && backText === 'Tags', `${w}: Open Your tags navigates to /tags with back label "Tags" (${JSON.stringify(backText)})`);
      } else {
        check(false, `${w}: Open Your tags button missing`);
      }
      check(!state.errors.length, `${w}: /tag/%23 no page errors`);
      await context.close();
    }
    // ---- a label written twice counts once ----
    {
      const { page, context, asked } = await open(browser, w, '/tag/music,music,live,track', (l) => ({ body: { items: [item('On ' + l.join(' and '))], tags: [] } }));
      await until(page, () => /On music and live and track/.test(document.querySelector('#tagbody').textContent));
      const r = await read(page);
      check(asked.join('|') === 'music,live,track' && r.solo.join() === 'music,live,track', `${w}: a repeated label counts once (asked ${asked.join('|')}, chips ${r.solo.join()})`);
      await context.close();
    }
    // ---- keyboard: × and a picked tag leave the focus where the user is ----
    {
      const { page, context, state } = await open(browser, w, '/tag/music,live,track', (l) => ({ body: { items: [item('On ' + l.join(' and '))], tags: [] } }));
      const focus = () => page.evaluate(() => { const a = document.activeElement; return a === document.body ? 'body' : a.dataset.tagRm ? 'x:' + a.dataset.tagRm : a.dataset.tagSolo ? 'tag:' + a.dataset.tagSolo : a.matches('.page-head h2') ? 'heading:' + a.textContent.trim() + (a.hasAttribute('data-navfocus') ? ':quiet' : ':ring') : a.tagName; });
      const press = async (sel, path) => { await page.focus(sel); await page.keyboard.press('Enter'); await until(page, (p) => decodeURIComponent(location.pathname) === p && !document.querySelector('#tagbody .skeleton'), path); await sleep(100); return focus(); };
      const mid = await press('[data-tag-rm="live"]', '/tag/music,track');
      check(mid === 'x:track', `${w}: Enter on a middle × moves focus to the next × (${mid})`);
      await page.keyboard.press('Shift+Tab');
      const back = await focus();
      check(back === 'tag:track', `${w}: Shift+Tab from there goes to its tag, not the top of the page (${back})`);
      const last = await press('[data-tag-rm="track"]', '/tag/music');
      check(last.startsWith('heading:') && last.endsWith(':quiet'), `${w}: Enter on × with two tags left: focus on the heading without ring (${last})`);
      await fx.go(page, '/tag/music,live,track'); await page.waitForSelector('[data-tag-rm="track"]');
      const end = await press('[data-tag-rm="track"]', '/tag/music,live');
      check(end === 'x:live', `${w}: Enter on the last × moves focus to the one before (${end})`);
      const solo = await press('[data-tag-solo="live"]', '/tag/live');
      check(solo.startsWith('heading:') && /#live/.test(solo) && solo.endsWith(':quiet'), `${w}: Enter on a picked tag: focus on the heading of its page without ring (${solo})`);
      // A click on × keeps the same place too
      await fx.go(page, '/tag/music,live,track'); await page.waitForSelector('[data-tag-rm="music"]');
      await page.click('[data-tag-rm="music"]'); await until(page, () => location.pathname.endsWith('/tag/live,track') && !document.querySelector('#tagbody .skeleton'));
      await sleep(100); const click = await focus();
      check(click === 'x:live', `${w}: a click on the first × moves focus to the next × (${click})`);
      check(!state.errors.length, `${w}: no page errors with the keyboard${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
      await context.close();
    }
    // ---- Pubky didn't answer: Try again asks again in place (it did nothing before) ----
    {
      let plan = { status: 502, body: { error: PINAKES } };
      const { page, context, state, asked } = await open(browser, w, '/tag/music,live', (l) => (l.length === 1 ? { body: { items: [item('On ' + l[0])], tags: [] } } : plan));
      const keys = w >= 1025;
      // (desktop presses with the keyboard, touch taps)
      const press = async (sel) => { if (keys) { await page.focus(sel); await page.keyboard.press('Enter'); } else await page.tap(sel); };
      const focusOn = (sel) => page.evaluate((q) => !!document.activeElement && document.activeElement.matches(q), sel);
      await until(page, () => document.querySelector('#tagbody [data-hretry]'));
      check(asked.length === 1 && /Pubky did not answer/.test((await read(page)).body), `${w}: an error from Pubky: Try again (${asked.length} asked)`);
      // Fails again: asked once more, under a placeholder, the picked tags stay; a held repeat Enter
      // doesn't cancel focus restoration onto the new Try again
      plan = { status: 502, body: { error: PINAKES }, wait: 600 };
      await press('#tagbody [data-hretry]');
      const held = await until(page, () => !!document.querySelector('#tagbody .skeleton'), null, 500);
      await page.evaluate(() => (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true })));
      const mid = await read(page);
      check(!!held && mid.del.join() === 'music,live', `${w}: Try again: a placeholder while Pubky is asked again, the picked tags stay (${mid.del.join()})`);
      await until(page, () => document.querySelector('#tagbody [data-hretry]') && !document.querySelector('#tagbody .skeleton'));
      check(asked.length === 2 && (await read(page)).path === '/tag/music,live', `${w}: failing again: asked once more on the same page, Try again again (${asked.length} asked)`);
      if (keys) check(await focusOn('#tagbody [data-hretry]'), `${w}: failing again, the keyboard is on the new Try again`);
      // Answers: the songs and Also tagged are drawn, no Try again left, #tagbody keeps data-navfocus
      plan = { body: { items: [item('On music and live')], tags: CO } };
      await press('#tagbody [data-hretry]');
      await until(page, () => /On music and live/.test(document.querySelector('#tagbody').textContent));
      const ok = await read(page);
      check(asked.length === 3 && !(await page.locator('#tagbody [data-hretry]').count()) && ok.add.join() === 'a-rather-long-tag-label-that-has-to-wrap,track,dracula' && fits(ok), `${w}: Try again draws the answer and its Also tagged (${ok.add.join()}, ${asked.length} asked)`);
      if (keys) check(await focusOn('#tagbody[data-navfocus]'), `${w}: answered, the keyboard is on #tagbody without ring`);
      await page.screenshot({ path: path.join(SHOTS, `retry-answered-${w}.png`) });
      // Clicking non-focusable space outside #main while Try again is in flight keeps focus on body instead of pulling it back
      if (keys) {
        await fx.go(page, '/tag/music,live'); plan = { status: 502, body: { error: PINAKES } };
        await until(page, () => document.querySelector('#tagbody [data-hretry]'));
        let answer; plan = { body: { items: [item('Moved away')], tags: CO }, until: new Promise((res) => { answer = res; }) };
        await press('#tagbody [data-hretry]');
        const emptyBox = await page.evaluate(() => {
          const takes = 'button, a[href], input, select, textarea, label, summary, [tabindex], [contenteditable], #main, dialog';
          for (let y = 4; y < innerHeight; y += 12) for (let x = 4; x < innerWidth; x += 12) { const el = document.elementFromPoint(x, y); if (el && !el.closest(takes)) return { x, y }; }
          return null;
        });
        check(!!emptyBox, `${w}: found empty space outside #main to click`);
        if (emptyBox) await page.mouse.click(emptyBox.x, emptyBox.y);
        check(await page.evaluate(() => !!document.querySelector('#tagbody .skeleton') && document.activeElement === document.body), `${w}: the click is before the answer`);
        answer();
        await until(page, () => /Moved away/.test(document.querySelector('#tagbody').textContent));
        check(await page.evaluate(() => document.activeElement === document.body), `${w}: clicking empty space outside #main while Try again loads keeps focus on body`);
      }
      if (ok.add.includes('track')) { await page.click('[data-tag-add="track"]'); await until(page, () => location.pathname.endsWith('/tag/music,live,track')); }
      check(asked[asked.length - 1] === 'music,live,track', `${w}: an Also tagged chip drawn by Try again narrows the page (${asked[asked.length - 1]})`);
      // A late answer for a page since left draws nothing there
      await fx.go(page, '/tag/music,live'); plan = { status: 502, body: { error: PINAKES } };
      await until(page, () => document.querySelector('#tagbody [data-hretry]'));
      plan = { body: { items: [item('Late for music and live')], tags: CO }, wait: 700 };
      await press('#tagbody [data-hretry]');
      await page.click('[data-tag-rm="live"]');
      await until(page, () => /On music/.test(document.querySelector('#tagbody').textContent));
      await sleep(1000);
      const left = await read(page);
      check(left.path === '/tag/music' && /On music/.test(left.body) && !/Late/.test(left.body) && !left.add.length, `${w}: a late answer for the page left draws nothing on the next one ("${left.body}")`);
      check(!state.errors.length, `${w}: no page errors with Try again${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
      await context.close();
    }
    // ---- mixed tag results (songs, tiles, collections, people, events) keep spacing and Also tagged alignment ----
    {
      const PK = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
      const { page, context, state } = await open(browser, w, '/tag/electronic', () => ({
        body: {
          // (a collection Pinakes knows comes as a playlist tile, one it doesn't as a post: both before the album, so a
          // tile's number counts in its own group)
          items: [
            { kind: 'track', title: 'Song One', artist: 'Artist', uri: fx.SONG },
            { kind: 'playlist', title: 'Night Mix', artist: 'Alice', uri: `pubky://${PK}/pub/social/v1/posts/0035WKVKQDHSQ` },
            { kind: 'other', title: 'Morning Mix', site: 'Pubky', uri: `pubky://${PK}/pub/social/v1/posts/0035WKVKQDHSR` },
            { kind: 'album', title: 'Album One', artist: 'Artist', uri: 'https://musicbrainz.org/release-group/b1a9c0e9-d987-4042-ae91-78d6a3267d69' },
            { kind: 'concert', title: 'Live set', description: 'Sat 20:00', site: 'ra.co', uri: 'https://ra.co/events/1' },
          ],
          collections: [{ id: '0035WKVKQDHSP', user: PK, name: 'Dawn Drone', items: 2, covers: [] }],
          people: [{ id: PK, name: 'Alice', reason: 'Tagged #electronic', tags: ['electronic'], following: false, follow_known: true }],
          tags: [['electronic', 4], ['live', 3], ['ambient', 2]],
        },
      }));
      await until(page, () => !!document.querySelector('#tagbody [data-hopen]') && !!document.querySelector('#tagbody .hpeople') && !!document.querySelector('#tagcotags .ptag'));
      const g = await page.evaluate(() => {
        const kids = [...document.querySelectorAll('#tagbody > *')];
        const gaps = kids.slice(1).map((el, i) => Math.round(el.getBoundingClientRect().top - kids[i].getBoundingClientRect().bottom));
        const chips = document.querySelector('#tagcotags .chips');
        const lbl = chips && chips.querySelector('span');
        const chip = chips && chips.querySelector('.ptag');
        const lr = lbl && lbl.getBoundingClientRect();
        const cr = chip && chip.getBoundingClientRect();
        return {
          gaps,
          align: chips ? getComputedStyle(chips).alignItems : '',
          lblH: lr ? Math.round(lr.height) : 0,
          chipH: cr ? Math.round(cr.height) : 0,
          midDiff: lr && cr ? Math.abs((lr.top + lr.height / 2) - (cr.top + cr.height / 2)) : 99,
        };
      });
      check(g.gaps.length === 4 && g.gaps.every((px) => px >= 16), `${w}: tag page songs, tiles, collections, people and events keep vertical gaps (${JSON.stringify(g.gaps)})`);
      check(g.align === 'center' && g.lblH > 0 && g.lblH < g.chipH - 4 && g.midDiff <= 2, `${w}: Also tagged label centers beside tag chips (align ${g.align}, ${g.lblH} vs ${g.chipH} px, diff ${g.midDiff.toFixed(1)})`);
      // Each kind is named above its own rows (an album's tile and a shared collection's look alike otherwise), every
      // collection under one heading (Pinakes' tile, the shared one, the post), its heading nearer its rows than the kind before
      const kinds = await page.evaluate(() => [...document.querySelectorAll('#tagbody > .hkind')].map((sec) => {
        const h = sec.querySelector(':scope > .section-head > h3'); const parts = [...sec.children].filter((x) => !x.matches('.section-head'));
        const what = (x) => (x.matches('[data-hgrid]') ? `tiles:${[...x.querySelectorAll('.tile')].map((t) => t.title || t.querySelector('.t').textContent).join('|')}` : x.matches('.hcols') ? 'collections' : x.matches('.hpeople') ? 'people' : x.querySelector('[data-hopen]') ? `rows:${[...x.querySelectorAll('[data-hopen] .name')].map((t) => t.textContent).join('|')}` : x.matches('.list') ? 'songs' : '?');
        const prev = sec.previousElementSibling;
        return { name: h ? h.textContent : '', has: parts.map(what).join(' + '),
          below: parts[0] ? Math.round(parts[0].getBoundingClientRect().top - h.getBoundingClientRect().bottom) : 0,
          inner: parts.slice(1).map((x, i) => Math.round(x.getBoundingClientRect().top - parts[i].getBoundingClientRect().bottom)),
          above: prev ? Math.round(sec.getBoundingClientRect().top - prev.getBoundingClientRect().bottom) : null };
      }));
      // (Pinakes' tile and the shared one in one grid: two grids put each tile on a row of its own)
      const want = [['Songs', 'songs'], ['Albums', 'tiles:Album One'], ['Collections', 'tiles:Night Mix|Dawn Drone + rows:Morning Mix'], ['People', 'people'], ['Concerts', 'rows:Live set']];
      check(JSON.stringify(kinds.map((k) => [k.name, k.has])) === JSON.stringify(want), `${w}: mixed tag page names each kind over its own rows, every collection under one (${JSON.stringify(kinds.map((k) => [k.name, k.has]))})`);
      // The collection tiles fill a row before they start the next one, as many on a row as the grid has columns
      const colRows = await page.evaluate(() => {
        const sec = [...document.querySelectorAll('#tagbody > .hkind')].find((x) => /Collections/.test(x.querySelector('h3').textContent));
        const tiles = sec ? [...sec.querySelectorAll('.tile')] : [];
        const grid = sec && sec.querySelector('.grid');
        const cols = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0;
        return { tiles: tiles.length, cols, rows: new Set(tiles.map((t) => Math.round(t.getBoundingClientRect().top))).size };
      });
      check(colRows.tiles === 2 && colRows.cols > 0 && colRows.rows === Math.ceil(colRows.tiles / colRows.cols), `${w}: the tag page's collection tiles share rows (${colRows.tiles} tiles, ${colRows.cols} columns, ${colRows.rows} rows)`);
      check(kinds.length === want.length && kinds.every((k) => k.below > 0 && k.below <= 16 && (k.above == null || k.above >= 24) && k.inner.every((px) => px >= 16)), `${w}: a kind's heading sits nearer its own rows (<= 16 px) than the kind before (>= 24 px), parts under one heading 16 px apart (${JSON.stringify(kinds.map((k) => [k.above, k.below, k.inner]))})`);
      // Each tile and row opens its own item: the album's tile is the first of its group, the collections' come before it
      const opens = async (sel) => {
        await page.click(sel, { timeout: 5000 });
        const to = await until(page, () => (location.pathname !== '/tag/electronic' ? location.pathname : null), null, 4000);
        await page.goBack();
        await until(page, () => location.pathname === '/tag/electronic' && !!document.querySelector('#tagbody > .hkind'));
        return to || '';
      };
      const album = await opens('#tagbody [data-hgrid] .tile[title="Album One"]');
      check(album.startsWith('/album/'), `${w}: the album's tile opens the album (${album})`);
      const mix = await opens('#tagbody [data-hgrid] .tile[title="Night Mix"]');
      check(mix.startsWith('/shared/') && mix.endsWith('0035WKVKQDHSQ'), `${w}: the collection's tile opens that shared collection (${mix})`);
      const dawn = await opens('#tagbody [data-hgrid] [data-hcol="0"]');
      check(dawn.startsWith('/shared/') && dawn.endsWith('0035WKVKQDHSP'), `${w}: the shared collection's tile in the same grid opens that collection (${dawn})`);
      const post = await opens('#tagbody [data-hevents] [data-hopen]');
      check(post.startsWith('/shared/') && post.endsWith('0035WKVKQDHSR'), `${w}: the shared post's row opens that collection, not the concert (${post})`);
      check(!state.errors.length, `${w}: no page errors on mixed tag page`);
      await page.screenshot({ path: path.join(SHOTS, `mixed-tags-${w}.png`) });
      await context.close();
    }
    // ---- collections-first tag page keeps 0 px top margin on .hcols ----
    {
      const PK = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
      const { page, context } = await open(browser, w, '/tag/collections-only', () => ({
        body: {
          items: [],
          collections: [{ id: '0035WKVKQDHSP', user: PK, name: 'Dawn Drone', items: 2, covers: [] }],
          tags: [],
        },
      }));
      await until(page, () => !!document.querySelector('#tagbody .hcols'));
      const firstMt = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('#tagbody .hcols')).marginTop) || 0);
      check(firstMt === 0, `${w}: collections-first #tagbody has 0 px top margin on .hcols (${firstMt} px)`);
      const lone = await page.evaluate(() => document.querySelectorAll('#tagbody h3, #tagbody .hkind').length);
      check(lone === 0, `${w}: a tag page of one kind names no kind (${lone} headings)`);
      await context.close();
    }
    // ---- one kind from several fields (collections as tiles, as shared ones, as posts) names none; a page of many
    //      tiles of one kind: the 14th opens its own item ----
    {
      const PK = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
      const { page, context } = await open(browser, w, '/tag/mixes', () => ({
        body: {
          items: [
            { kind: 'playlist', title: 'Night Mix', uri: `pubky://${PK}/pub/social/v1/posts/0035WKVKQDHSQ` },
            { kind: 'other', title: 'Morning Mix', site: 'Pubky', uri: `pubky://${PK}/pub/social/v1/posts/0035WKVKQDHSR` },
          ],
          collections: [{ id: '0035WKVKQDHSP', user: PK, name: 'Dawn Drone', items: 2, covers: [] }],
          tags: [],
        },
      }));
      const drawn = await until(page, () => !!document.querySelector('#tagbody [data-hgrid] [data-hcol]') && !!document.querySelector('#tagbody [data-hopen]'));
      check(drawn === true, `${w}: collections from three fields are drawn, the shared one in the tiles' grid (${drawn})`);
      const named = await page.evaluate(() => document.querySelectorAll('#tagbody h3, #tagbody .hkind').length);
      check(named === 0, `${w}: collections only, from three fields, name no kind (${named} headings)`);
      await context.close();
    }
    {
      const albums = Array.from({ length: 15 }, (_, k) => ({ kind: 'album', title: `Album ${k + 1}`, artist: 'Artist', uri: `https://musicbrainz.org/release-group/b1a9c0e9-d987-4042-ae91-78d6a3267d${String(k + 1).padStart(2, '0')}` }));
      const { page, context } = await open(browser, w, '/tag/albums', () => ({ body: { items: albums, tags: [] } }));
      await until(page, () => document.querySelectorAll('#tagbody [data-hgrid] .tile').length === 15);
      await page.click('#tagbody [data-hgrid] .tile[title="Album 14"]', { timeout: 5000 });
      const to = await until(page, () => (location.pathname !== '/tag/albums' ? location.pathname : null), null, 4000);
      check(to === '/album/mb-b1a9c0e9-d987-4042-ae91-78d6a3267d14', `${w}: on a page of 15 albums the 14th tile opens its album (${to})`);
      await context.close();
    }
    // ---- same spacing inside Home section card (.hbody) and full Home section page (#hsfull) ----
    {
      const PK = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
      const mixedHome = {
        items: [
          { kind: 'track', title: 'Song One', artist: 'Artist', uri: fx.SONG },
          { kind: 'playlist', title: 'Night Mix', artist: 'Alice', uri: `pubky://${PK}/pub/social/v1/posts/0035WKVKQDHSQ` },
          { kind: 'album', title: 'Album One', artist: 'Artist', uri: 'https://musicbrainz.org/release-group/b1a9c0e9-d987-4042-ae91-78d6a3267d69' },
          { kind: 'concert', title: 'Live set', description: 'Sat 20:00', site: 'ra.co', uri: 'https://ra.co/events/1' },
        ],
        collections: [{ id: '0035WKVKQDHSP', user: PK, name: 'Dawn Drone', items: 2, covers: [] }],
        people: [{ id: PK, name: 'Alice', reason: 'Tagged #electronic', tags: ['electronic'], following: false, follow_known: true }],
        tags: [],
      };
      const { page, context, state } = await fx.create(browser, w, {
        touch: w < 1025,
        fixtures: {
          '/discover/explore/following': { body: mixedHome },
          '/discover/explore/tags': { body: { tags: [], items: [] } },
          '/discover/explore/trending-songs': { body: { items: [] } },
          '/discover/explore/trending-albums': { body: { items: [] } },
          '/discover/explore/trending-artists': { body: { items: [] } },
          '/discover/explore/concerts': { body: { items: [] } },
          '/discover/explore/podcasts': { body: { items: [] } },
          '/home/yours': { body: { items: [] } },
          '/discover/explore/new': { body: { items: [] } },
        },
      });
      await page.setViewportSize({ width: w, height: 900 });
      await fx.go(page, '/home/following');
      await until(page, () => !!document.querySelector('#hsfull [data-hopen]') && !!document.querySelector('#hsfull .hpeople'));
      const hg = await page.evaluate(() => {
        const kids = [...document.querySelectorAll('#hsfull > *')];
        return kids.slice(1).map((el, i) => Math.round(el.getBoundingClientRect().top - kids[i].getBoundingClientRect().bottom));
      });
      check(hg.length === 4 && hg.every((px) => px >= 16), `${w}: full Home section keeps vertical gaps (${JSON.stringify(hg)})`);
      const hk = await page.evaluate(() => [...document.querySelectorAll('#hsfull > .hkind > .section-head > h3')].map((h) => h.textContent));
      check(JSON.stringify(hk) === JSON.stringify(['Songs', 'Albums', 'Collections', 'People', 'Concerts']), `${w}: full Home section names each kind (${JSON.stringify(hk)})`);
      // The collection Pinakes knows and the shared one lie in one grid here too, and each opens its own collection
      const hc = await page.evaluate(() => {
        const sec = [...document.querySelectorAll('#hsfull > .hkind')].find((x) => x.querySelector('h3').textContent === 'Collections');
        return sec ? { grids: sec.querySelectorAll('.grid').length, tiles: [...sec.querySelectorAll('.grid > .tile .t')].map((t) => t.textContent) } : null;
      });
      check(!!hc && hc.grids === 1 && hc.tiles.join('|') === 'Night Mix|Dawn Drone', `${w}: full Home section puts both collections in one grid (${JSON.stringify(hc)})`);
      for (const [sel, id] of [['.tile[title="Night Mix"]', '0035WKVKQDHSQ'], ['[data-hcol="0"]', '0035WKVKQDHSP']]) {
        await page.click(`#hsfull [data-hgrid] ${sel}`, { timeout: 5000 });
        const to = await until(page, () => (location.pathname !== '/home/following' ? location.pathname : null), null, 4000);
        check(to === `/shared/${PK}/${id}`, `${w}: full Home section: the tile opens its own collection (${to})`);
        await page.goBack();
        await until(page, () => location.pathname === '/home/following' && !!document.querySelector('#hsfull [data-hcol]'));
      }
      await fx.go(page, '/search');
      await until(page, () => !!document.querySelector('#ex-following .hbody [data-hopen]') && !!document.querySelector('#ex-following .hbody .hpeople'));
      const cg = await page.evaluate(() => {
        const kids = [...document.querySelectorAll('#ex-following .hbody > *')];
        return kids.slice(1).map((el, i) => Math.round(el.getBoundingClientRect().top - kids[i].getBoundingClientRect().bottom));
      });
      check(cg.length === 4 && cg.every((px) => px >= 16), `${w}: Discover card (.hbody) keeps vertical gaps (${JSON.stringify(cg)})`);
      const ck = await page.evaluate(() => document.querySelectorAll('#ex-following .hbody .hkind').length);
      check(ck === 0, `${w}: a Discover row keeps its kinds unnamed under its own title (${ck} named)`);
      check(!state.errors.length, `${w}: no page errors on mixed Home pages`);
      await context.close();
    }
    // ---- long labels, nothing found ----
    {
      const long = ['a-rather-long-tag-label-that-has-to-wrap', 'another-quite-long-label-for-a-phone', 'third'];
      const { page, context } = await open(browser, w, '/tag/' + long.join(','), () => ({ body: { items: [], tags: [], note: 'Nothing tagged with all of these yet.' } }));
      await until(page, () => !document.querySelector('#tagbody .skeleton'));
      const r = await read(page);
      check(r.del.length === 3 && fits(r), `${w}: long labels and nothing found: chips stay, nothing wider than the screen (page ${r.wide}, chips end at ${r.right} of ${r.vw})`);
      await context.close();
    }
    // ---- event/other rows on a tag page are keyboard-reachable and open with Enter ----
    if (w >= 1025) {
      const { page, context, state } = await open(browser, w, '/tag/ambient', () => ({ body: { items: [item('Ambient Festival')], tags: [] } }));
      await page.addInitScript(() => { window.__opened = []; window.open = (u) => { window.__opened.push(u); return {}; }; });
      await fx.go(page, '/tag/ambient');
      await until(page, () => document.querySelector('#tagbody [data-hopen]'));
      const rowMeta = await page.evaluate(() => {
        const r = document.querySelector('#tagbody [data-hopen]');
        return { tab: r.getAttribute('tabindex'), role: r.getAttribute('role') };
      });
      await page.focus('#tagbody [data-hopen]');
      await page.keyboard.press('Enter');
      await sleep(100);
      const opened = await page.evaluate(() => window.__opened || []);
      check(rowMeta.tab === '0' && rowMeta.role === 'link' && opened.some((u) => /Ambient%20Festival/.test(u)), `${w}: tag page link row is a link to a screen reader and opens on Enter (${JSON.stringify(rowMeta)}, ${JSON.stringify(opened)})`);
      check(!state.errors.length, `${w}: no page errors on tag page link row`);
      await context.close();
    }
    // ---- phone bottom nav & Back consistency across Collections -> Your tags -> Tag page and Genres -> Manage tags ----
    if (w === 360) {
      const activeTab = (p) => p.evaluate(() => document.querySelector('#bottomnav .bnav.on')?.dataset.bnav || null);
      const backLabel = (p) => p.evaluate(() => document.querySelector('#main [data-back]')?.textContent?.trim() || null);
      // 1) Phone mode without home/genres: Collections -> Your tags -> Tag page keeps Collections highlighted; direct /tag/ambient backs to Discover
      {
        const PHONE_CAPS = ['search', 'items', 'sources', 'songs', 'bookmarks', 'collections', 'tags'];
        const { page, context, state } = await fx.create(browser, w, {
          mobile: true,
          fixtures: {
            '/info': { body: { name: 'This phone', mode: 'phone', offline: false, capabilities: PHONE_CAPS } },
            '/pubky': { body: { user: 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo', name: 'Me', connected: true } },
            '/tags': { body: { tags: [{ label: 'dub', uri: fx.SONG }], pending: 0 } },
            '/home/tag': { body: { items: [item('On dub')], tags: [] } },
          },
        });
        await fx.go(page, '/playlists');
        await page.waitForSelector('#pltagsview', { timeout: 8000 });
        check((await activeTab(page)) === 'playlists', `${w}: phone mode Collections starts on playlists tab (${await activeTab(page)})`);
        await page.click('#pltagsview');
        await until(page, () => location.pathname === '/tags' && !!document.querySelector('[data-ytopen="dub"]'));
        check((await backLabel(page)) === 'Collections' && (await activeTab(page)) === 'playlists', `${w}: Collections -> Your tags keeps Collections tab active (${await backLabel(page)}, ${await activeTab(page)})`);
        await page.click('[data-ytopen="dub"]');
        await until(page, () => location.pathname === '/tag/dub' && !!document.querySelector('#tagbody') && !document.querySelector('#tagbody .skeleton'));
        check((await backLabel(page)) === 'Your tags' && (await activeTab(page)) === 'playlists', `${w}: Your tags -> Tag page keeps Collections tab active (${await backLabel(page)}, ${await activeTab(page)})`);
        await fx.go(page, '/tags');
        await until(page, () => location.pathname === '/tags' && !!document.querySelector('[data-ytopen="dub"]'));
        check((await backLabel(page)) === 'Collections' && (await activeTab(page)) === 'playlists', `${w}: direct /tags in phone mode highlights Collections (${await backLabel(page)}, ${await activeTab(page)})`);
        await fx.go(page, '/tag/dub');
        await until(page, () => location.pathname === '/tag/dub' && !!document.querySelector('#tagbody') && !document.querySelector('#tagbody .skeleton'));
        check((await backLabel(page)) === 'Discover' && (await activeTab(page)) === 'search', `${w}: direct /tag/dub without home backs to Discover and highlights search (${await backLabel(page)}, ${await activeTab(page)})`);
        await page.click('#main [data-back]');
        await until(page, () => location.pathname === '/search');
        check((await page.evaluate(() => location.pathname)) === '/search' && (await activeTab(page)) === 'search', `${w}: tapping Discover back on /tag/dub goes to /search`);
        check(!state.errors.length, `${w}: no page errors in phone tag navigation`);
        await context.close();
      }
      // 2) Node with Genres: Genres -> Manage tags -> Tag page keeps Library highlighted, direct /tags highlights Library
      {
        const { page, context, state } = await fx.create(browser, w, {
          mobile: true,
          fixtures: {
            '/pubky': { body: { user: 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo', name: 'Me', connected: true } },
            '/library/genres': { body: [{ id: 1, name: 'Ambient', albums: 1, tracks: 2 }] },
            '/tags': { body: { tags: [{ label: 'dub', uri: fx.SONG }], pending: 0 } },
            '/home/tag': { body: { items: [item('On dub')], tags: [] } },
          },
        });
        await fx.go(page, '/genres');
        await page.waitForSelector('#openmytags', { timeout: 8000 });
        await page.click('#openmytags');
        await until(page, () => location.pathname === '/tags' && !!document.querySelector('[data-ytopen="dub"]'));
        check((await backLabel(page)) === 'Genres' && (await activeTab(page)) === 'library', `${w}: Genres -> Your tags keeps Library tab active (${await backLabel(page)}, ${await activeTab(page)})`);
        await page.click('[data-ytopen="dub"]');
        await until(page, () => location.pathname === '/tag/dub' && !!document.querySelector('#tagbody') && !document.querySelector('#tagbody .skeleton'));
        check((await backLabel(page)) === 'Your tags' && (await activeTab(page)) === 'library', `${w}: Genres -> Your tags -> Tag page keeps Library tab active (${await backLabel(page)}, ${await activeTab(page)})`);
        await fx.go(page, '/tags');
        await until(page, () => location.pathname === '/tags' && !!document.querySelector('[data-ytopen="dub"]'));
        check((await backLabel(page)) === 'Genres' && (await activeTab(page)) === 'library', `${w}: direct /tags on node with Genres highlights Library (${await backLabel(page)}, ${await activeTab(page)})`);
        check(!state.errors.length, `${w}: no page errors in node tag navigation`);
        await context.close();
      }
    }
  }
  // ---- phone: Tag page people cards (.hperson-row) and Smart collection editor inputs at 200% text zoom ----
  {
    const BEN = 'pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy';
    const TAG_FIX = {
      '/pubky': { body: { user: 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo', name: 'Me', connected: true } },
      '/home/tag': {
        body: {
          items: [item('On ambient')],
          tags: [['chill', 4]],
          people: [{
            id: BEN,
            name: 'Ben Harper',
            reason: 'Tagged #ambient and 4 more',
            tags: ['ambient', 'chill', 'dub-techno'],
            following: false,
            follow_known: true,
          }],
        },
      },
      '/smart/preview': { body: { tracks: [fx.track], matched: 1 } },
    };
    for (const cfg of [
      { label: '320-phone', width: 320, mobile: true, touch: true, zoom: 1, wrap: true },
      { label: '320-layout-phone', width: 320, mobile: false, touch: false, zoom: 1, layoutPhone: true, wrap: true },
      { label: '360-phone', width: 360, mobile: true, touch: true, zoom: 1, wrap: false },
      { label: '412-android', width: 412, mobile: true, touch: true, zoom: 1, android: true, wrap: false },
      { label: '800-layout-phone', width: 800, mobile: false, touch: false, zoom: 1, layoutPhone: true, wrap: false },
      { label: '360-phone-z130', width: 360, mobile: true, touch: true, zoom: 1.3, wrap: true },
      { label: '360-phone-z200', width: 360, mobile: true, touch: true, zoom: 2, wrap: true },
      { label: '320-phone-z200', width: 320, mobile: true, touch: true, zoom: 2, wrap: true },
    ]) {
      const { page, context, state } = await fx.create(browser, cfg.width, { mobile: cfg.mobile, touch: cfg.touch, fixtures: TAG_FIX });
      try {
        if (cfg.android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
        if (cfg.layoutPhone) await context.addInitScript(() => { localStorage.setItem('pm.layout', 'phone'); });
        await fx.go(page, '/tag/ambient');
        await page.waitForSelector('.hperson-row [data-hfollow]', { timeout: 8000 });
        if (cfg.zoom > 1) { await textZoom(page, cfg.zoom); await page.waitForTimeout(100); }
        const pinfo = await page.evaluate(() => {
          const row = document.querySelector('.hperson-row');
          const grow = row.querySelector('.grow');
          const follow = row.querySelector('[data-hfollow]');
          follow.scrollIntoView({ block: 'center', behavior: 'instant' });
          const name = row.querySelector('.name');
          const chips = [...row.querySelectorAll('.hperson-tags .ptag-l')];
          const tagsBox = row.querySelector('.hperson-tags');
          const rb = follow.getBoundingClientRect();
          const gapEl = document.elementFromPoint(rb.left + rb.width / 2, rb.top - 4);
          const gapNearEl = document.elementFromPoint(rb.left + rb.width / 2, rb.top - 2);
          const b = getComputedStyle(follow, '::before');
          const hasBefore = b.content !== 'none';
          const hitW = rb.width - (hasBefore ? parseFloat(b.left || 0) + parseFloat(b.right || 0) : 0);
          const hitH = rb.height - (hasBefore ? parseFloat(b.top || 0) + parseFloat(b.bottom || 0) : 0);
          return {
            wide: document.documentElement.scrollWidth - innerWidth,
            mainWide: document.getElementById('main').scrollWidth - document.getElementById('main').clientWidth,
            growW: Math.round(grow.getBoundingClientRect().width),
            growBottom: Math.round(grow.getBoundingClientRect().bottom),
            followTop: Math.round(rb.top),
            followH: Math.round(rb.height * 10) / 10,
            tagsBottom: tagsBox ? Math.round(tagsBox.getBoundingClientRect().bottom) : 0,
            hasBefore,
            gapEl: !!gapEl,
            gapHitFollow: !!gapEl && (gapEl === follow || follow.contains(gapEl)),
            gapNearEl: !!gapNearEl,
            gapNearHitFollow: !!gapNearEl && (gapNearEl === follow || follow.contains(gapNearEl)),
            hitW: Math.round(hitW * 10) / 10,
            hitH: Math.round(hitH * 10) / 10,
            nameClip: name.scrollWidth > name.clientWidth + 1,
            chipClips: chips.filter((c) => c.scrollWidth > c.clientWidth + 1).map((c) => c.textContent.trim()),
          };
        });
        check(pinfo.wide <= 0 && pinfo.mainWide <= 0, `${cfg.label} person card: no horizontal overflow (${pinfo.wide}, main ${pinfo.mainWide})`);
        check(pinfo.hitW >= 43.5 && pinfo.hitH >= 43.5, `${cfg.label} person card: Follow target >= 44 px (${pinfo.hitW}×${pinfo.hitH})`);
        if (cfg.wrap) {
          // (its own box, without the reach a touch screen adds: a narrow desktop window has none)
          check(pinfo.followH >= 43.5, `${cfg.label} person card: Follow on its own line is itself 44 px high (${pinfo.followH})`);
          check(pinfo.followTop >= pinfo.growBottom - 1 && pinfo.followTop >= pinfo.tagsBottom, `${cfg.label} person card: Follow wraps cleanly below details (${pinfo.followTop} >= ${pinfo.growBottom})`);
          check(!pinfo.hasBefore && pinfo.gapEl && !pinfo.gapHitFollow && pinfo.gapNearEl && !pinfo.gapNearHitFollow, `${cfg.label} person card: gap above wrapped Follow drops ::before reach and does not hit Follow`);
          check(pinfo.growW >= (cfg.width >= 360 ? 200 : 170) && !pinfo.nameClip && pinfo.chipClips.length === 0, `${cfg.label} person card: name and tag chips keep full width without clipping (grow=${pinfo.growW}, nameClip=${pinfo.nameClip}, chips=${JSON.stringify(pinfo.chipClips)})`);
        } else {
          check(pinfo.followTop < pinfo.growBottom, `${cfg.label} person card: Follow stays side-by-side (${pinfo.followTop} < ${pinfo.growBottom})`);
        }
        await page.locator('.hperson-row').screenshot({ path: path.join(SHOTS, `tag-person-${cfg.label}.png`) });

        if (cfg.label === '320-phone' || cfg.label === '360-phone-z200' || cfg.label === '320-phone-z200') {
          await fx.go(page, '/tag/progressiveelectroni');
          await page.waitForSelector('#tagmkcol', { timeout: 8000 });
          if (cfg.zoom > 1) { await textZoom(page, cfg.zoom); await page.waitForTimeout(100); }
          const linfo = await page.evaluate(() => {
            const m = document.getElementById('main');
            const h2 = m.querySelector('.page-head h2');
            const mr = m.getBoundingClientRect();
            const hr = h2.getBoundingClientRect();
            return {
              wide: document.documentElement.scrollWidth - innerWidth,
              mainWide: m.scrollWidth - m.clientWidth,
              h2Over: Math.round((hr.right - mr.right) * 10) / 10,
            };
          });
          check(linfo.wide <= 0 && linfo.mainWide <= 0 && linfo.h2Over <= 0.5, `${cfg.label} 20-char tag page: heading wraps inside #main (${JSON.stringify(linfo)})`);
          await page.screenshot({ path: path.join(SHOTS, `tag-long-${cfg.label}.png`) });
        }

        if (['320-phone', '360-phone', '412-android', '360-phone-z130', '360-phone-z200', '320-phone-z200'].includes(cfg.label)) {
          await page.click('#tagmkcol');
          await page.waitForSelector('#smmore', { timeout: 8000 });
          if (cfg.zoom > 1) { await textZoom(page, cfg.zoom); await page.waitForTimeout(100); }
          const rinfo = await page.evaluate(() => {
            const m = document.getElementById('main');
            const box = document.querySelector('.reachopts');
            const opts = [...box.querySelectorAll('.reachopt')];
            const rows = opts.map((o) => Math.round(o.getBoundingClientRect().top));
            const firstRowCount = rows.filter((t) => Math.abs(t - rows[0]) <= 2).length;
            const minW = Math.min(...opts.map((o) => o.getBoundingClientRect().width));
            return {
              wide: document.documentElement.scrollWidth - innerWidth,
              mainWide: m.scrollWidth - m.clientWidth,
              boxW: Math.round(box.getBoundingClientRect().width),
              minW: Math.round(minW),
              cols: firstRowCount,
            };
          });
          const wantCols = cfg.zoom > 1 || cfg.width < 340 ? 1 : 2;
          check(rinfo.wide <= 0 && rinfo.mainWide <= 0, `${cfg.label} smart-edit reachopts: no horizontal overflow (${JSON.stringify(rinfo)})`);
          check(rinfo.cols === wantCols && (wantCols === 2 || rinfo.minW >= rinfo.boxW - 2), `${cfg.label} smart-edit reachopts: ${wantCols} column(s) (${JSON.stringify(rinfo)})`);
          await page.locator('.reachopts').screenshot({ path: path.join(SHOTS, `smart-reach-${cfg.label}.png`) });
        }

        if (cfg.zoom >= 2) {
          await page.evaluate(() => { document.querySelector('#smmore').open = true; });
          await page.click('#smadd');
          await page.locator('[data-smrule="0"] [data-k="field"]').selectOption('year');
          await page.click('#smadd');
          await page.fill('#smlimit', '1000');
          await page.fill('#smminutes', '1200');
          if (await page.locator('#smexdays').count()) await page.fill('#smexdays', '365');
          await page.fill('[data-smrule="0"] [data-k="value"]', '1990');
          await page.fill('[data-smrule="0"] [data-k="to"]', '2020');
          await page.fill('[data-smrule="1"] [data-k="value"]', 'ambient');
          const sinfo = await page.evaluate(() => {
            const m = document.getElementById('main');
            const c = document.createElement('canvas').getContext('2d');
            const fitPlaceholder = (el) => {
              const st = getComputedStyle(el);
              c.font = `${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
              const textW = c.measureText(el.placeholder).width;
              const innerW = el.clientWidth - parseFloat(st.paddingLeft) - parseFloat(st.paddingRight);
              return { w: Math.round(el.getBoundingClientRect().width), innerW: Math.round(innerW), textW: Math.round(textW), fits: innerW >= textW - 1 };
            };
            const fitVal = (el) => ({ w: Math.round(el.getBoundingClientRect().width), fits: el.scrollWidth <= el.clientWidth + 1 });
            const r1 = document.querySelector('[data-smrule="1"]');
            const r1Inp = r1.querySelector('[data-k="value"]').getBoundingClientRect();
            const r1Rm = r1.querySelector('[data-smrm]').getBoundingClientRect();
            return {
              wide: document.documentElement.scrollWidth - innerWidth,
              mainWide: m.scrollWidth - m.clientWidth,
              exart: fitPlaceholder(document.querySelector('#smexart')),
              exgen: document.querySelector('#smexgen') ? fitPlaceholder(document.querySelector('#smexgen')) : null,
              exdays: document.querySelector('#smexdays') ? fitVal(document.querySelector('#smexdays')) : null,
              limit: fitVal(document.querySelector('#smlimit')),
              minutes: fitVal(document.querySelector('#smminutes')),
              yFrom: fitVal(document.querySelector('[data-smrule="0"] [data-k="value"]')),
              yTo: fitVal(document.querySelector('[data-smrule="0"] [data-k="to"]')),
              sameRowRm: Math.abs(r1Rm.top - r1Inp.top) <= 10,
            };
          });
          check(sinfo.wide <= 0 && sinfo.mainWide <= 0, `${cfg.label} smart-edit: no horizontal overflow (${sinfo.wide}, main ${sinfo.mainWide})`);
          check(sinfo.exart.fits && (!sinfo.exgen || sinfo.exgen.fits), `${cfg.label} smart-edit: exclude placeholders fit without clipping (${JSON.stringify({ exart: sinfo.exart, exgen: sinfo.exgen })})`);
          check(sinfo.limit.fits && sinfo.minutes.fits && (!sinfo.exdays || sinfo.exdays.fits) && sinfo.yFrom.fits && sinfo.yTo.fits, `${cfg.label} smart-edit: number inputs fit 3–4 digits (${JSON.stringify({ limit: sinfo.limit, minutes: sinfo.minutes, exdays: sinfo.exdays, yFrom: sinfo.yFrom, yTo: sinfo.yTo })})`);
          check(sinfo.sameRowRm, `${cfg.label} smart-edit: text rule keeps remove button on the same row`);
          await page.locator('#smmore').screenshot({ path: path.join(SHOTS, `smart-edit-rules-${cfg.label}.png`) });
        }
        check(!state.errors.length, `${cfg.label}: no page errors`);
      } finally { await context.close(); }
    }
    // Narrow desktop (Layout > Desktop at 480 px, 200% text zoom) also renders #smexgen (22ch) and #smexdays (10ch)
    {
      const { page, context, state } = await fx.create(browser, 480, { mobile: false, touch: false, fixtures: TAG_FIX });
      try {
        await context.addInitScript(() => { localStorage.setItem('pm.layout', 'desktop'); });
        await fx.go(page, '/tag/ambient');
        await page.waitForSelector('#tagmkcol', { timeout: 8000 });
        await textZoom(page, 2);
        await page.waitForTimeout(100);
        await page.click('#tagmkcol');
        await page.waitForSelector('#smmore', { timeout: 8000 });
        await page.evaluate(() => { document.querySelector('#smmore').open = true; });
        await page.fill('#smexdays', '365');
        const dinfo = await page.evaluate(() => {
          const c = document.createElement('canvas').getContext('2d');
          const fitPlaceholder = (el) => {
            const st = getComputedStyle(el);
            c.font = `${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
            const textW = c.measureText(el.placeholder).width;
            const innerW = el.clientWidth - parseFloat(st.paddingLeft) - parseFloat(st.paddingRight);
            return { w: Math.round(el.getBoundingClientRect().width), innerW: Math.round(innerW), textW: Math.round(textW), fits: innerW >= textW - 1 };
          };
          const exdays = document.querySelector('#smexdays');
          return {
            wide: document.documentElement.scrollWidth - innerWidth,
            exgen: fitPlaceholder(document.querySelector('#smexgen')),
            exdays: { w: Math.round(exdays.getBoundingClientRect().width), fits: exdays.scrollWidth <= exdays.clientWidth + 1 },
          };
        });
        check(dinfo.wide <= 0 && dinfo.exgen.fits && dinfo.exdays.fits, `480-desktop-z200 smart-edit: #smexgen and #smexdays fit without clipping or overflow (${JSON.stringify(dinfo)})`);
        check(!state.errors.length, `480-desktop-z200: no page errors`);
      } finally { await context.close(); }
    }
  }
  // ---- pollTagPending preserves keyboard focus inside #tagbody and #tagcotags ----
  {
    const EXT_PENDING = 'https://tidal.com/track/998877';
    const STREAM_PENDING = 'tidal:track:998877';
    const matched2 = { ...fx.track2, id: 2, title: 'Pending Song', mbid: fx.track2.mbid, canonical_uri: fx.SONG2 };
    for (const [w, mobile] of [[1280, false], [360, true]]) {
      let pollCount = 0;
      const { page, context, state } = await fx.create(browser, w, { mobile, touch: mobile, tracks: [fx.track, matched2] });
      try {
        await context.route('**/v1/home/tag?*', async (r) => {
          pollCount++;
          const body = pollCount === 1
            ? {
                items: [
                  { uri: EXT_PENDING, playable: STREAM_PENDING, title: matched2.title, artist: 'Sefa, Dr. Peacock', kind: 'track', site: 'TIDAL', plays_from: { service: 'tidal', kind: 'track', id: '998877', label: 'TIDAL', url: EXT_PENDING, mode: 'full' }, sources: [{ service: 'tidal', stream_uri: STREAM_PENDING, url: EXT_PENDING }] },
                ],
                tags: [['dub', 2]],
                identity_pending: true,
              }
            : {
                items: [
                  { uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', in_library: fx.track, kind: 'track', site: 'Your library', plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library', url: null, mode: 'full' } },
                  { uri: fx.SONG2, entry_uris: [fx.SONG2], title: matched2.title, artist: 'Sefa, Dr. Peacock', in_library: matched2, kind: 'track', site: 'Your library', plays_from: { service: 'library', kind: 'track', id: '2', label: 'Your library', url: null, mode: 'full' }, sources: [{ service: 'library', track_id: 2 }, { service: 'tidal', stream_uri: STREAM_PENDING, url: EXT_PENDING }] },
                ],
                tags: [['dub', 2]],
                identity_pending: false,
              };
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        });
        await fx.go(page, '/tag/chill');
        await page.waitForSelector(`#tagbody .srow[data-suri="${STREAM_PENDING}"] [data-smore]`, { timeout: 8000 });
        await page.locator(`#tagbody .srow[data-suri="${STREAM_PENDING}"] [data-smore]`).focus();
        await until(page, () => document.querySelectorAll('#tagbody .srow').length === 2 && !!document.querySelector('#tagbody .srow[data-tid="2"]'), null, 8000);
        await sleep(50);
        const kept = await page.evaluate(() => {
          const a = document.activeElement;
          const r = a && a.closest('.srow');
          return {
            hasMore: !!(a && a.hasAttribute('data-smore')),
            tid: r ? r.dataset.tid : null,
            srow: r ? r.dataset.srow : null,
            tag: a ? a.tagName : null,
          };
        });
        check(pollCount >= 2 && kept.hasMore && kept.tid === '2' && kept.srow === '1', `${w}: pollTagPending keeps focus on resolved row's ⋯ via sources[].stream_uri after reordering (${JSON.stringify({ pollCount, ...kept })})`);
        if (w === 1280 || w === 360) await page.screenshot({ path: path.join(SHOTS, `tag-poll-focus-${w}.png`) });
        check(!state.errors.length, `${w} pollTagPending: no page errors`);
      } finally { await context.close(); }

      // Also verify [data-splay] (desktop), #tagcotags [data-tag-add="dub"] disappearance fallback (skips hidden [data-splay] on phone), and #tagcotags focus preservation
      {
        let p2 = 0;
        let resolveP3;
        const p3Done = new Promise((res) => { resolveP3 = res; });
        let releaseP3;
        const p3Gate = new Promise((res) => { releaseP3 = res; });
        const { page, context, state } = await fx.create(browser, w, { mobile, touch: mobile, tracks: [fx.track, matched2] });
        try {
          await context.route('**/v1/home/tag?*', async (r) => {
            p2++;
            if (p2 >= 3) await p3Gate;
            const body = {
              items: p2 === 1
                ? [{ uri: EXT_PENDING, playable: STREAM_PENDING, title: matched2.title, artist: 'Sefa, Dr. Peacock', kind: 'track', site: 'TIDAL', plays_from: { service: 'tidal', kind: 'track', id: '998877', label: 'TIDAL', url: EXT_PENDING, mode: 'full' } }]
                : [{ uri: fx.SONG2, entry_uris: [fx.SONG2, EXT_PENDING], title: matched2.title, artist: 'Sefa, Dr. Peacock', in_library: matched2, kind: 'track', site: 'Your library', plays_from: { service: 'library', kind: 'track', id: '2', label: 'Your library', url: null, mode: 'full' }, sources: [{ service: 'tidal', stream_uri: STREAM_PENDING, url: EXT_PENDING }] }],
              tags: p2 >= 3 ? [] : [['dub', 2], ['ambient', 1]],
              identity_pending: p2 < 3,
            };
            const out = r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
            if (p2 >= 3) resolveP3();
            return out;
          });
          await fx.go(page, '/tag/chill');
          if (!mobile) {
            await page.waitForSelector(`#tagbody .srow[data-suri="${STREAM_PENDING}"] [data-splay]`, { timeout: 8000 });
            await page.locator(`#tagbody .srow[data-suri="${STREAM_PENDING}"] [data-splay]`).focus();
            await until(page, () => !!document.querySelector('#tagbody .srow[data-tid="2"]'), null, 8000);
            await sleep(50);
            const splayKept = await page.evaluate(() => {
              const a = document.activeElement;
              const r = a && a.closest('.srow');
              return { hasSplay: !!(a && a.hasAttribute('data-splay')), tid: r ? r.dataset.tid : null };
            });
            check(p2 >= 2 && splayKept.hasSplay && splayKept.tid === '2', `${w}: pollTagPending keeps focus on [data-splay] (${JSON.stringify(splayKept)})`);
          } else {
            await page.waitForSelector('#tagcotags [data-tag-add="dub"]', { timeout: 8000 });
          }

          // Move focus to #tagcotags [data-tag-add="dub"]; on poll 3 co-tags clear, so focus falls back to visible row control (skipping hidden [data-splay] on phone)
          await page.locator('#tagcotags [data-tag-add="dub"]').focus();
          releaseP3();
          await Promise.race([p3Done, sleep(8000)]);
          await sleep(100);
          const cotFallback = await page.evaluate((isMob) => {
            const a = document.activeElement;
            const r = a && a.closest('.srow');
            return {
              tid: r ? r.dataset.tid : null,
              attr: a ? (a.hasAttribute('data-splay') ? 'splay' : a.hasAttribute('data-smore') ? 'smore' : a.tagName) : null,
              visible: !!(a && a.getClientRects().length > 0),
              expected: isMob ? 'smore' : 'splay',
            };
          }, mobile);
          check(p2 >= 3 && cotFallback.tid === '2' && cotFallback.visible && cotFallback.attr === cotFallback.expected, `${w}: pollTagPending fallback from vanished #tagcotags lands on visible ${cotFallback.expected} (${JSON.stringify(cotFallback)})`);
          check(!state.errors.length, `${w} pollTagPending splay/cotags: no page errors`);
        } finally { releaseP3(); await context.close(); }
      }

      // Also verify pollTagPending preserves the scroll anchor when switching streaming sources,
      // and keeps both focus and scroll anchor when resolving to sources[].track_id without in_library.
      {
        const QOBUZ_STREAM = 'qobuz:track:555666';
        const QOBUZ_URL = 'https://open.qobuz.com/track/555666';
        const fillers = Array.from({ length: 30 }, (_, i) => ({
          uri: `https://musicbrainz.org/recording/55555555-5555-4555-8555-${String(i + 10).padStart(12, '0')}`,
          title: `Filler Song ${i + 1}`,
          artist: 'Sefa',
          kind: 'track',
          site: 'TIDAL',
          plays_from: { service: 'tidal', kind: 'track', id: String(800 + i), label: 'TIDAL', url: `https://tidal.com/track/${800 + i}`, mode: 'full' },
          sources: [{ service: 'tidal', stream_uri: `tidal:track:${800 + i}`, url: `https://tidal.com/track/${800 + i}` }],
        }));
        let p3 = 0;
        let rel2; const gate2 = new Promise((res) => { rel2 = res; });
        let seen2; const seen2P = new Promise((res) => { seen2 = res; });
        let rel3; const gate3 = new Promise((res) => { rel3 = res; });
        let seen3; const seen3P = new Promise((res) => { seen3 = res; });
        const { page, context, state } = await fx.create(browser, w, { mobile, touch: mobile, tracks: [fx.track, matched2] });
        await page.setViewportSize({ width: w, height: 640 });
        try {
          await context.route('**/v1/home/tag?*', async (r) => {
            p3++;
            if (p3 === 2) { seen2(); await Promise.race([gate2, sleep(10000)]); }
            if (p3 >= 3) { seen3(); await Promise.race([gate3, sleep(10000)]); }
            const body = p3 === 1
              ? {
                  items: [
                    ...fillers.slice(0, 6),
                    { uri: EXT_PENDING, playable: STREAM_PENDING, title: matched2.title, artist: 'Sefa, Dr. Peacock', kind: 'track', site: 'TIDAL', plays_from: { service: 'tidal', kind: 'track', id: '998877', label: 'TIDAL', url: EXT_PENDING, mode: 'full' }, sources: [{ service: 'tidal', stream_uri: STREAM_PENDING, url: EXT_PENDING }] },
                    ...fillers.slice(6),
                  ],
                  tags: [['dub', 2]],
                  identity_pending: true,
                }
              : p3 === 2
                ? {
                    items: [
                      { uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', in_library: fx.track, kind: 'track', site: 'Your library', plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library', url: null, mode: 'full' } },
                      ...fillers.slice(0, 6),
                      { uri: fx.SONG2, entry_uris: [fx.SONG2, EXT_PENDING], title: matched2.title, artist: 'Sefa, Dr. Peacock', kind: 'track', site: 'Qobuz', plays_from: { service: 'qobuz', kind: 'track', id: '555666', label: 'Qobuz', url: QOBUZ_URL, mode: 'full' }, sources: [{ service: 'qobuz', stream_uri: QOBUZ_STREAM, url: QOBUZ_URL }, { service: 'tidal', stream_uri: STREAM_PENDING, url: EXT_PENDING }] },
                      ...fillers.slice(6),
                    ],
                    tags: [['dub', 2]],
                    identity_pending: true,
                  }
                : {
                    items: [
                      { uri: fx.SONG, title: fx.track.title, artist: 'Sefa, Dr. Peacock', in_library: fx.track, kind: 'track', site: 'Your library', plays_from: { service: 'library', kind: 'track', id: '1', label: 'Your library', url: null, mode: 'full' } },
                      ...fillers.slice(0, 7),
                      { uri: fx.SONG2, entry_uris: [fx.SONG2, EXT_PENDING], title: matched2.title, artist: 'Sefa, Dr. Peacock', kind: 'track', site: 'Your library', plays_from: { service: 'library', kind: 'track', id: '2', label: 'Your library', url: null, mode: 'full' }, sources: [{ service: 'library', track_id: 2 }, { service: 'qobuz', stream_uri: QOBUZ_STREAM, url: QOBUZ_URL }] },
                      ...fillers.slice(7),
                    ],
                    tags: [['dub', 2]],
                    identity_pending: false,
                  };
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
          });
          await fx.go(page, '/tag/chill');
          await page.waitForSelector(`#tagbody .srow[data-suri="${STREAM_PENDING}"] [data-smore]`, { timeout: 8000 });
          await page.evaluate((suri) => {
            const m = document.querySelector('#main');
            const row = document.querySelector(`#tagbody .srow[data-suri="${suri}"]`);
            const mr = m.getBoundingClientRect();
            m.scrollTop += (row.getBoundingClientRect().top - mr.top) + 10;
          }, STREAM_PENDING);
          const topBefore2 = await page.evaluate((suri) => document.querySelector(`#tagbody .srow[data-suri="${suri}"]`).getBoundingClientRect().top, STREAM_PENDING);
          await page.locator(`#tagbody .srow[data-suri="${STREAM_PENDING}"] [data-smore]`).evaluate((el) => el.focus({ preventScroll: true }));
          await Promise.race([seen2P, sleep(8000).then(() => { throw new Error('poll 2 not sent'); })]);
          rel2();
          await until(page, (u) => !!document.querySelector(`#tagbody .srow[data-suri="${u}"]`), QOBUZ_STREAM, 8000);
          await sleep(50);
          const afterPoll2 = await page.evaluate((u) => {
            const a = document.activeElement;
            const r = a && a.closest('.srow');
            const target = document.querySelector(`#tagbody .srow[data-suri="${u}"]`);
            return {
              hasMore: !!(a && a.hasAttribute('data-smore')),
              suri: r ? r.dataset.suri : null,
              srow: r ? r.dataset.srow : null,
              top: target ? target.getBoundingClientRect().top : null,
            };
          }, QOBUZ_STREAM);
          check(afterPoll2.hasMore && afterPoll2.suri === QOBUZ_STREAM && afterPoll2.srow === '7', `${w}: pollTagPending keeps focus on switched stream_uri (${JSON.stringify(afterPoll2)})`);
          check(afterPoll2.top != null && Math.abs(afterPoll2.top - topBefore2) <= 2, `${w}: pollTagPending preserves scroll anchor when stream_uri switches (${topBefore2.toFixed(1)} -> ${afterPoll2.top?.toFixed(1)})`);

          const topBefore3 = afterPoll2.top;
          await Promise.race([seen3P, sleep(8000).then(() => { throw new Error('poll 3 not sent'); })]);
          rel3();
          await until(page, () => !!document.querySelector('#tagbody .srow[data-tid="2"]'), null, 8000);
          await sleep(50);
          const afterPoll3 = await page.evaluate(() => {
            const a = document.activeElement;
            const r = a && a.closest('.srow');
            const target = document.querySelector('#tagbody .srow[data-tid="2"]');
            return {
              hasMore: !!(a && a.hasAttribute('data-smore')),
              tid: r ? r.dataset.tid : null,
              srow: r ? r.dataset.srow : null,
              top: target ? target.getBoundingClientRect().top : null,
            };
          });
          check(afterPoll3.hasMore && afterPoll3.tid === '2' && afterPoll3.srow === '8', `${w}: pollTagPending keeps focus on sources[].track_id without in_library (${JSON.stringify(afterPoll3)})`);
          check(afterPoll3.top != null && Math.abs(afterPoll3.top - topBefore3) <= 2, `${w}: pollTagPending preserves scroll anchor when resolving to track_id (${topBefore3.toFixed(1)} -> ${afterPoll3.top?.toFixed(1)})`);
          check(!state.errors.length, `${w} pollTagPending sources/scroll: no page errors`);
        } finally { rel2 && rel2(); rel3 && rel3(); await context.close(); }
      }

      // Also verify pollTagPending keeps keyboard focus on a shared collection tile's [data-hcolplay]
      {
        const SH_USER = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';
        const SH_ID = '0035WKVKQDHSM';
        let p4 = 0;
        let rel4; const gate4 = new Promise((res) => { rel4 = res; });
        let seen4; const seen4P = new Promise((res) => { seen4 = res; });
        const { page, context, state } = await fx.create(browser, w, { mobile, touch: mobile, tracks: [fx.track, matched2] });
        try {
          await context.route('**/v1/home/tag?*', async (r) => {
            p4++;
            if (p4 >= 2) { seen4(); await Promise.race([gate4, sleep(10000)]); }
            const body = {
              items: p4 === 1
                ? [{ uri: EXT_PENDING, playable: STREAM_PENDING, title: matched2.title, artist: 'Sefa, Dr. Peacock', kind: 'track', site: 'TIDAL', plays_from: { service: 'tidal', kind: 'track', id: '998877', label: 'TIDAL', url: EXT_PENDING, mode: 'full' } }]
                : [{ uri: fx.SONG2, entry_uris: [fx.SONG2], title: matched2.title, artist: 'Sefa, Dr. Peacock', in_library: matched2, kind: 'track', site: 'Your library', plays_from: { service: 'library', kind: 'track', id: '2', label: 'Your library', url: null, mode: 'full' } }],
              collections: [{ id: SH_ID, user: SH_USER, name: 'Night Drive', items: 4, covers: [] }],
              tags: [['dub', 2]],
              identity_pending: p4 < 2,
            };
            return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
          });
          await fx.go(page, '/tag/chill');
          await page.waitForSelector('#tagbody [data-hcol="0"] [data-hcolplay="0"]', { timeout: 8000 });
          await page.locator('#tagbody [data-hcol="0"] [data-hcolplay="0"]').focus();
          await Promise.race([seen4P, sleep(8000).then(() => { throw new Error('hcolPlay poll 2 not sent'); })]);
          rel4();
          await until(page, () => !!document.querySelector('#tagbody .srow[data-tid="2"]'), null, 8000);
          await sleep(50);
          const hcolFocus = await page.evaluate(() => {
            const a = document.activeElement;
            const tile = a && a.closest('[data-hcol]');
            return {
              hcol: tile ? tile.dataset.hcol : null,
              hasPlay: !!(a && a.hasAttribute('data-hcolplay')),
            };
          });
          check(p4 >= 2 && hcolFocus.hcol === '0' && hcolFocus.hasPlay, `${w}: pollTagPending keeps focus on shared collection [data-hcolplay] (${JSON.stringify(hcolFocus)})`);
          check(!state.errors.length, `${w} pollTagPending hcolPlay: no page errors`);
        } finally { rel4 && rel4(); await context.close(); }
      }
    }
  }
  // ---- an older answer never draws over a newer one: a poll for songs still being identified is out when Try again
  //      asks again; Try again's answer draws, the poll's (slower, from before) is dropped and its polls stop ----
  {
    const lib = (t) => ({ uri: t.canonical_uri, title: t.title, artist: 'Sefa, Dr. Peacock', in_library: t, kind: 'track', site: 'Your library', plays_from: { service: 'library', kind: 'track', id: String(t.id), label: 'Your library', url: null, mode: 'full' } });
    const stale = { uri: 'https://tidal.com/track/554433', playable: 'tidal:track:554433', title: 'Stale Song', artist: 'Someone', kind: 'track', site: 'TIDAL', plays_from: { service: 'tidal', kind: 'track', id: '554433', label: 'TIDAL', url: 'https://tidal.com/track/554433', mode: 'full' } };
    for (const [w, mobile] of [[1280, false], [768, false], [360, true]]) {
      let n = 0; let releasePoll; const pollGate = new Promise((r) => { releasePoll = r; });
      let pollSeen; const pollSeenP = new Promise((r) => { pollSeen = r; });
      const { page, context, state } = await fx.create(browser, w, { mobile, touch: w < 1025, tracks: [fx.track, fx.track2] });
      try {
        await context.route('**/v1/home/tag?*', async (r) => {
          const k = ++n;
          let body;
          if (k === 1) body = { items: [lib(fx.track)], tags: [], partial: true, identity_pending: true };
          else if (k === 2) { pollSeen(); await Promise.race([pollGate, sleep(10000)]); body = { items: [lib(fx.track), stale], tags: [], partial: true, identity_pending: true }; }
          else if (k === 3) body = { items: [lib(fx.track), lib(fx.track2)], tags: [], identity_pending: false };
          else body = { items: [stale], tags: [], partial: true, identity_pending: true };
          r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
        });
        await fx.go(page, '/tag/chill');
        await page.waitForSelector('#tagbody [data-hretry]', { timeout: 8000 });
        await Promise.race([pollSeenP, sleep(10000).then(() => { throw new Error(`${w}: the poll's GET /home/tag (2nd) was not sent`); })]);
        await page.click('#tagbody [data-hretry]');
        const fresh = await until(page, () => !!document.querySelector('#tagbody .srow[data-tid="2"]'), null, 8000);
        check(!!fresh, `${w}: Try again's answer draws (Road Home is there)`);
        releasePoll();
        // (the poll's answer lands now: give it time to draw if it would, then read what stands)
        const drewStale = await until(page, () => /Stale Song/.test(document.querySelector('#tagbody').innerText), null, 1500);
        await sleep(400);
        const now = await page.evaluate(() => ({
          rows: [...document.querySelectorAll('#tagbody .srow .name')].map((x) => x.textContent.trim()),
          retry: !!document.querySelector('#tagbody [data-hretry]'),
          play: (() => { const b = document.querySelector('#tagplay'); return b ? { hidden: b.hidden, disabled: b.disabled } : null; })(),
        }));
        check(!drewStale && now.rows.join('|') === 'Journey Through Time|Road Home' && !now.retry, `${w}: the older poll answer, landing after Try again's, draws nothing (${JSON.stringify(now)})`);
        check(now.play && !now.play.hidden && !now.play.disabled, `${w}: Play songs stays usable after the dropped answer (${JSON.stringify(now.play)})`);
        check(n === 3, `${w}: the older read's polls stop: 3 asks in all (${n})`);
        await page.screenshot({ path: path.join(SHOTS, `tag-poll-after-retry-${w}.png`) });
        check(!state.errors.length, `${w} poll after Try again: no page errors (${state.errors.slice(0, 2).join(' | ')})`);
      } finally { releasePoll(); await context.close(); }
    }
    // ---- the other order: Try again has no answer yet when the poll's lands. The poll's draws, so the page is usable
    //      again; then Try again's answer draws over it and the older polls stop ----
    for (const [w, mobile] of [[1280, false], [360, true]]) {
      let n = 0; const gate = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; };
      const pollAsked = gate(); const pollGo = gate(); const retryAsked = gate(); const retryGo = gate();
      const within = (p, what) => Promise.race([p, sleep(10000).then(() => { throw new Error(`${w}: ${what}`); })]);
      const { page, context, state } = await fx.create(browser, w, { mobile, touch: w < 1025, tracks: [fx.track, fx.track2] });
      try {
        await context.route('**/v1/home/tag?*', async (r) => {
          const k = ++n;
          let body = { items: [lib(fx.track), stale], tags: [], partial: true, identity_pending: true };
          if (k === 1) body = { items: [lib(fx.track)], tags: [], partial: true, identity_pending: true };
          else if (k === 2) { pollAsked.go(); await Promise.race([pollGo.p, sleep(20000)]); }
          else if (k === 3) { retryAsked.go(); await Promise.race([retryGo.p, sleep(30000)]); body = { items: [lib(fx.track), lib(fx.track2)], tags: [], identity_pending: false }; }
          r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
        });
        const look = () => page.evaluate(() => {
          const b = document.querySelector('#tagplay');
          return { rows: [...document.querySelectorAll('#tagbody .srow .name')].map((x) => x.textContent.trim()).join('|'), retry: !!document.querySelector('#tagbody [data-hretry]'), play: !!b && !b.hidden && !b.disabled, skeleton: !!document.querySelector('#tagbody .skeleton') };
        });
        await fx.go(page, '/tag/chill');
        await page.waitForSelector('#tagbody [data-hretry]', { timeout: 8000 });
        await within(pollAsked.p, "the poll's GET /home/tag (2nd) was not sent");
        await page.click('#tagbody [data-hretry]');
        await within(retryAsked.p, "Try again's GET /home/tag (3rd) was not sent");
        pollGo.go();
        await until(page, () => /Stale Song/.test(document.querySelector('#tagbody').innerText), null, 5000);
        const mid = await look();
        check(mid.rows === 'Journey Through Time|Stale Song' && mid.retry && mid.play && !mid.skeleton, `${w}: Try again without an answer: the poll's answer draws, with Try again and Play songs (${JSON.stringify(mid)})`);
        retryGo.go();
        await until(page, () => !!document.querySelector('#tagbody .srow[data-tid="2"]'), null, 8000);
        await sleep(200); const asked = n;
        await sleep(1500);
        const end = await look();
        check(end.rows === 'Journey Through Time|Road Home' && !end.retry && end.play, `${w}: then Try again's answer draws and stays (${JSON.stringify(end)})`);
        check(n === asked, `${w}: the older read's polls stop once Try again's answer has drawn (${asked}, then ${n})`);
        check(!state.errors.length, `${w} poll before Try again's answer: no page errors (${state.errors.slice(0, 2).join(' | ')})`);
      } finally { pollGo.go(); retryGo.go(); await context.close(); }
    }
  }
  await browser.close();
  console.log(failed ? `${failed} failed` : 'all passed'); console.log(`screenshots: ${SHOTS}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
