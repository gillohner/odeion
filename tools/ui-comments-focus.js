// Keyboard focus and empty-state recovery in Comments (03-dialogs.js mountComments):
//   * Top-level comment Post keeps focus while in flight (aria-disabled), ignores double submit,
//     moves focus to the fresh comment textarea on desktop/keyboard (or heading on phone tap, or
//     Try again if reload fails), and keeps focus on Post if POST fails.
//   * Reply Post takes focus on to the replies' button once the reply box closes,
//     and keeps focus on Post if POST fails.
//   * Delete comment/reply keeps focus on Delete while in flight (and on failure), moves focus to
//     next comment -> previous comment -> parent Reply -> comment box (or heading on phone tap),
//     and replaces empty comment/reply lists with "No comments yet." / "No replies yet.".
//   * Moving focus away during an in-flight POST/DELETE leaves focus where the user put it.
//   * Held Enter (repeat: true) on Try again keeps focus restoration working and on Reply does
//     not toggle the reply box open/closed repeatedly.
// Real UI in Chromium, isolated responses (tools/ui-fixture.js).
//   node tools/ui-comments-focus.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'comments-focus-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(page, fn, label, arg) {
  const end = Date.now() + 7000;
  while (Date.now() < end) {
    if (await page.evaluate(fn, arg)) return;
    await sleep(40);
  }
  throw new Error('Timed out: ' + label);
}

const ME = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const THEM = 'pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy';
const post = (k, id) => `pubky://${k}/pub/social/v1/posts/${id}`;

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, mobile] of [[1280, false], [768, false], [360, true]]) {
      const at = `${width}${mobile ? '-phone' : ''}`;
      let topThread = [
        { post: post(THEM, '0034C'), id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 1, mine: false, parent: fx.SONG },
        { post: post(ME, '0034A'), id: '0034A', author: ME, name: 'Me', content: 'My comment', at: Date.now() - 120000, replies: 0, mine: true, parent: fx.SONG },
      ];
      let annReplies = [
        { post: post(ME, '0034R1'), id: '0034R1', author: ME, name: 'Me', content: 'My reply', at: Date.now() - 30000, replies: 0, mine: true, parent: post(THEM, '0034C') },
      ];
      let getGate = null;
      let replyGetGate = null;
      let postGate = null;
      let delGate = null;
      let failGet = false;
      let failPost = false;
      let failDel = false;
      let postsSent = 0;
      let getsAsked = 0; // (reads of the comments of this page, not of replies)
      let itemAsked = 0;
      let myReview = null;

      const { page, context, state } = await fx.create(browser, width, {
        mobile,
        fixtures: { '/tags': { body: { uri: fx.SONG, tags: [] } } },
      });
      // (the whole page drawn again, as after a bookmark; not a click of theirs, which would end the focus rules)
      const redrawPage = () => page.evaluate(() => document.querySelector('#ifav').click());

      await page.route('**/v1/item/song/lib-1*', async (r) => {
        itemAsked++;
        return r.fallback();
      });
      await page.route('**/v1/reviews*', async (r) => {
        const req = r.request();
        if (req.method() === 'PUT') {
          const b = req.postDataJSON();
          myReview = { author: ME, you: true, rating: b.rating ?? null, text: b.text || '' };
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(myReview) });
        }
        if (req.method() === 'DELETE') {
          myReview = null;
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ deleted: true }) });
        }
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ reviews: myReview ? [myReview] : [] }) });
      });

      await page.route('**/v1/comments*', async (r) => {
        const req = r.request();
        const u = new URL(req.url());
        if (req.method() === 'GET') {
          const p = u.searchParams.get('post');
          if (!p) getsAsked++;
          const snapTop = topThread; const snapReplies = annReplies;
          if (p && replyGetGate) await replyGetGate;
          if (getGate) await getGate;
          if (failGet) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Nexus unavailable' }) });
          if (p) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ parent: p, indexed: true, comments: snapReplies }) });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ parent: fx.SONG, indexed: true, comments: snapTop }) });
        }
        if (req.method() === 'POST') {
          postsSent++;
          if (postGate) await postGate;
          if (failPost) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Homeserver busy' }) });
          const b = req.postDataJSON();
          const c = { post: post(ME, `0034N${postsSent}`), id: `0034N${postsSent}`, author: ME, name: 'Me', content: b.content, at: Date.now(), replies: 0, mine: true, parent: b.uri || b.reply_to };
          if (b.uri) topThread = [c, ...topThread];
          else { annReplies = [...annReplies, c]; topThread = topThread.map((x) => (x.post === b.reply_to ? { ...x, replies: (x.replies || 0) + 1 } : x)); }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(c) });
        }
        if (req.method() === 'DELETE') {
          if (delGate) await delGate;
          if (failDel) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Delete failed' }) });
          const target = u.searchParams.get('post');
          topThread = topThread.filter((c) => c.post !== target);
          if (annReplies.some((c) => c.post === target)) {
            annReplies = annReplies.filter((c) => c.post !== target);
            topThread = topThread.map((x) => (x.post === post(THEM, '0034C') ? { ...x, replies: Math.max(0, (x.replies || 0) - 1) } : x));
          }
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ deleted: 1 }) });
        }
        return r.fallback();
      });

      try {
        await fx.go(page, '/song/lib-1');
        await page.waitForSelector('#icomments li.comment');
        const sec = page.locator('#icomments');

        // 1. Top-level POST: failure keeps focus on Post, in-flight stays focusable, success focuses textarea (or h3 on phone tap)
        const topBox = sec.locator('.comments-body > form.comment-form textarea');
        const topBtn = sec.locator('.comments-body > form.comment-form button');
        await topBox.fill('First try');
        await topBtn.focus();
        failPost = true;
        await page.keyboard.press('Enter');
        await page.locator('.toast.error', { hasText: 'Homeserver busy' }).waitFor();
        check(await page.evaluate(() => document.activeElement?.matches('#icomments .comments-body > form.comment-form button')), `${at}: failed top-level Post keeps focus on Post`);
        failPost = false;

        let releasePost; postGate = new Promise((res) => { releasePost = res; });
        const beforeCount = postsSent;
        await page.keyboard.press('Enter');
        await until(page, () => document.querySelector('#icomments .comments-body > form.comment-form button')?.getAttribute('aria-disabled') === 'true', 'Post marked aria-disabled');
        check(await page.evaluate(() => {
          const b = document.querySelector('#icomments .comments-body > form.comment-form button');
          return document.activeElement === b && !b.disabled;
        }), `${at}: in-flight Post keeps focus and avoids native disabled blur`);
        await page.keyboard.press('Enter'); // duplicate press while busy is dropped
        await sleep(60);
        check(postsSent === beforeCount + 1, `${at}: duplicate Enter while in flight sends only one POST (${postsSent - beforeCount})`);
        releasePost(); postGate = null;
        await sec.locator('li.comment', { hasText: 'First try' }).waitFor();
        check(postsSent === beforeCount + 1, `${at}: and still only one once it is listed (${postsSent - beforeCount})`);
        check(await page.evaluate(() => document.activeElement?.matches('#icomments .comments-body > form.comment-form textarea')), `${at}: keyboard top-level Post moves focus to fresh textarea`);

        // 1b. Held Enter on Post does not insert line breaks into the emptied comment box once focus lands there
        await topBox.fill('Held enter test');
        await topBtn.focus();
        let releaseHoldPost; postGate = new Promise((res) => { releaseHoldPost = res; });
        const holdBefore = postsSent;
        await page.keyboard.down('Enter');
        await until(page, () => document.querySelector('#icomments .comments-body > form.comment-form button')?.getAttribute('aria-disabled') === 'true', 'held Post in flight');
        releaseHoldPost(); postGate = null;
        await sec.locator('li.comment', { hasText: 'Held enter test' }).waitFor();
        await until(page, () => document.activeElement?.matches('#icomments .comments-body > form.comment-form textarea'), 'focus returned to textarea');
        for (let k = 0; k < 5; k++) { await page.keyboard.down('Enter'); await sleep(35); }
        await page.keyboard.up('Enter');
        check(postsSent === holdBefore + 1 && await topBox.inputValue() === '', `${at}: held Enter on Post adds no line breaks to emptied textarea (${JSON.stringify(await topBox.inputValue())})`);
        await page.keyboard.press('Enter');
        check(await topBox.inputValue() === '\n', `${at}: releasing Enter lets normal Enter insert a newline again`);
        await topBox.fill('');

        if (mobile) {
          // Phone touch tap on Post should NOT raise soft keyboard by focusing textarea, nor drop to body
          await topBox.fill('Phone tap post');
          await topBtn.tap();
          await sec.locator('li.comment', { hasText: 'Phone tap post' }).waitFor();
          check(await page.evaluate(() => document.activeElement?.matches('#icomments h3[data-navfocus]')), `${at}: phone touch Post moves focus to Comments heading (not textarea/body)`);
        }

        // 2. Top-level POST succeeds, reload show() fails -> focus stays on Post while reload is in flight, then goes to [data-cagain];
        //    held Enter on Try again during an in-flight reload keeps focus on #icomments h3
        await topBox.fill('Reload fails');
        await topBtn.focus();
        let releaseGet; getGate = new Promise((res) => { releaseGet = res; });
        failGet = true;
        // (the read after this post is out, so the post itself is done; the toast says the same words as the one before)
        const readsBefore = getsAsked; await page.keyboard.press('Enter');
        { const end = Date.now() + 7000; while (getsAsked === readsBefore && Date.now() < end) await sleep(20); }
        check(getsAsked === readsBefore + 1, `${at}: the comments are read again after the post`);
        check(await page.evaluate(() => {
          const b = document.querySelector('#icomments .comments-body > form.comment-form button');
          return document.activeElement === b && !b.disabled;
        }), `${at}: Post keeps focus while follow-up GET /comments is in flight`);
        releaseGet(); getGate = null;
        await sec.locator('[data-cagain]').waitFor();
        check(await page.evaluate(() => document.activeElement?.matches('#icomments [data-cagain]')), `${at}: failed reload after Post focuses Try again`);

        failGet = false;
        let releaseRetry; getGate = new Promise((res) => { releaseRetry = res; });
        await sec.locator('[data-cagain]').focus();
        await page.keyboard.press('Enter');
        await until(page, () => document.querySelector('#icomments [data-cagain]')?.getAttribute('aria-disabled') === 'true', 'Try again in flight');
        await page.evaluate(() => {
          document.querySelector('#icomments [data-cagain]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, repeat: true }));
        });
        releaseRetry(); getGate = null;
        await sec.locator('li.comment', { hasText: 'Reload fails' }).waitFor();
        check(await page.evaluate(() => document.activeElement?.matches('#icomments h3[data-navfocus]')), `${at}: Try again after held repeat Enter during reload still moves focus to Comments heading`);

        // 3. Held repeat Enter on Reply button does not toggle form repeatedly
        const ann = sec.locator('li.comment', { hasText: 'First comment' });
        const annReplyBtn = ann.locator(':scope > .toolbar [data-creply]');
        await annReplyBtn.focus();
        const prevented = await annReplyBtn.evaluate((b) => {
          const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, repeat: true });
          return !b.dispatchEvent(ev);
        });
        check(prevented, `${at}: repeat Enter on Reply button is prevented`);

        // 4. Reply POST: failure keeps focus on Reply Post; success closes reply box and returns focus to [data-creply]
        await annReplyBtn.click();
        const rForm = ann.locator(':scope > .comment-sub > form.comment-form');
        await rForm.locator('textarea').fill('A keyboard reply');
        await rForm.locator('button').focus();
        failPost = true;
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; }); // (the first post's error says the same words and may still be there)
        await page.keyboard.press('Enter');
        await page.locator('.toast.error', { hasText: 'Homeserver busy' }).waitFor();
        check(await page.evaluate(() => document.activeElement?.matches('#icomments .comment-sub > form.comment-form button')), `${at}: failed reply Post keeps focus on reply Post`);
        failPost = false;

        await page.keyboard.press('Enter');
        await ann.locator('.comment-sub li.comment', { hasText: 'A keyboard reply' }).waitFor();
        check((await rForm.count()) === 0, `${at}: reply form closes after posting`);
        check(await page.evaluate(() => {
          const li = [...document.querySelectorAll('#icomments li.comment')].find((x) => x.textContent.includes('First comment'));
          return document.activeElement === li?.querySelector(':scope > .toolbar [data-creplies]');
        }), `${at}: reply Post takes focus on to the parent's replies`);

        // 5. Delete reply failure keeps focus on Delete; deleting replies down to 0 renders "No replies yet." and returns focus to parent Reply button
        const r1Del = ann.locator('.comment-sub li.comment', { hasText: 'My reply' }).locator('[data-cdel]');
        await r1Del.focus();
        await page.keyboard.press('Enter');
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await page.locator('.toast', { hasText: 'Comment deleted' }).waitFor();
        check(await page.evaluate(() => {
          const li = [...document.querySelectorAll('#icomments .comment-sub li.comment')].find((x) => x.textContent.includes('A keyboard reply'));
          return document.activeElement === li?.querySelector(':scope > .toolbar [data-creply]');
        }), `${at}: deleting first reply moves focus to next reply`);

        const r2Del = ann.locator('.comment-sub li.comment', { hasText: 'A keyboard reply' }).locator('[data-cdel]');
        await r2Del.focus();
        failDel = true;
        await page.keyboard.press('Enter');
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await page.locator('.toast.error', { hasText: 'Delete failed' }).waitFor();
        check(await page.evaluate(() => {
          const li = [...document.querySelectorAll('#icomments .comment-sub li.comment')].find((x) => x.textContent.includes('A keyboard reply'));
          return document.activeElement === li?.querySelector(':scope > .toolbar [data-cdel]');
        }), `${at}: failed Delete keeps focus on Delete button`);
        failDel = false;

        let releaseDel; delGate = new Promise((res) => { releaseDel = res; });
        await page.keyboard.press('Enter');
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await until(page, () => [...document.querySelectorAll('#icomments [data-cdel]')].some((b) => b.getAttribute('aria-disabled') === 'true' && !document.querySelector('dialog[open]')), 'Delete in flight');
        check(await page.evaluate(() => document.activeElement?.matches('#icomments .comment-sub [data-cdel][aria-disabled="true"]') && !document.activeElement.disabled), `${at}: Delete keeps the focus while the request is out`);
        releaseDel(); delGate = null;
        await ann.locator('.comment-sub p', { hasText: 'No replies yet.' }).waitFor();
        check((await ann.locator(':scope > .toolbar [data-creplies]').count()) === 0, `${at}: deleting last reply removes reply count button`);
        check(await page.evaluate(() => {
          const li = [...document.querySelectorAll('#icomments .comments-body > ul.comments > li.comment')].find((x) => x.textContent.includes('First comment'));
          return document.activeElement === li?.querySelector(':scope > .toolbar [data-creply]');
        }), `${at}: deleting last reply moves focus to parent Reply button`);

        // 5b. A reply posted under "No replies yet.": those words go at once, also when the replies can't be read
        await page.keyboard.press('Enter');
        await rForm.locator('textarea').fill('Another reply');
        await rForm.locator('button').focus();
        failGet = true;
        await page.keyboard.press('Enter');
        await ann.locator(':scope > .toolbar [data-creplies]', { hasText: '1 reply' }).waitFor();
        await page.locator('.toast.error', { hasText: 'Nexus unavailable' }).waitFor();
        check(await ann.locator('.comment-sub p', { hasText: 'No replies yet.' }).count() === 0, `${at}: "1 reply" has no "No replies yet." under it`);
        failGet = false;

        // 6. User acting elsewhere during an in-flight POST (clicking/tapping outside any control, or opening tag input -> typing) prevents focus theft
        await topBox.fill('Focus elsewhere');
        await topBtn.focus();
        let releaseMovePost; postGate = new Promise((res) => { releaseMovePost = res; });
        await page.keyboard.press('Enter');
        await until(page, () => document.querySelector('#icomments .comments-body > form.comment-form button')?.getAttribute('aria-disabled') === 'true', 'Post in flight for acted test');
        if (!mobile) {
          await page.mouse.click(2, 2);
          releaseMovePost(); postGate = null;
          await sec.locator('li.comment', { hasText: 'Focus elsewhere' }).waitFor();
          check(await page.evaluate(() => document.activeElement === document.body), `${at}: clicking outside during POST does not steal focus back to textarea`);
        } else {
          await sec.locator('li.comment .comment-text').first().tap();
          releaseMovePost(); postGate = null;
          await sec.locator('li.comment', { hasText: 'Focus elsewhere' }).waitFor();
          check(await page.evaluate(() => document.activeElement === document.getElementById('main')), `${at}: tapping comment text during POST keeps focus on #main`);

          await topBox.fill('Focus outside topbar');
          await topBtn.focus();
          let releaseBodyPost; postGate = new Promise((res) => { releaseBodyPost = res; });
          await page.keyboard.press('Enter');
          await until(page, () => document.querySelector('#icomments .comments-body > form.comment-form button')?.getAttribute('aria-disabled') === 'true', 'Post in flight for outside tap test');
          const gap = await page.evaluate(() => {
            const t = document.querySelector('header.topbar')?.getBoundingClientRect();
            if (!t) return null;
            for (let x = t.left + 4; x < t.right - 4; x += 4) {
              const el = document.elementFromPoint(x, t.top + 1);
              if (el && el.matches('header.topbar')) return { x, y: t.top + 1 };
            }
            return null;
          });
          if (!gap) throw new Error('No non-control spot found on phone topbar');
          await page.mouse.click(gap.x, gap.y);
          releaseBodyPost(); postGate = null;
          await sec.locator('li.comment', { hasText: 'Focus outside topbar' }).waitFor();
          check(await page.evaluate(() => document.activeElement === document.body), `${at}: clicking header edge outside controls during POST leaves focus on body`);

          await topBox.fill('Focus in tag');
          await topBtn.focus();
          let releaseTagPost; postGate = new Promise((res) => { releaseTagPost = res; });
          await page.keyboard.press('Enter');
          await until(page, () => document.querySelector('#icomments .comments-body > form.comment-form button')?.getAttribute('aria-disabled') === 'true', 'Post in flight for tag input test');
          await page.locator('[data-htag-plus]').click();
          await page.locator('#htags input[data-htag-add]').waitFor();
          await page.keyboard.type('z');
          releaseTagPost(); postGate = null;
          await sec.locator('li.comment', { hasText: 'Focus in tag' }).waitFor();
          check(await page.evaluate(() => document.activeElement?.matches('#htags input[data-htag-add]')), `${at}: opening tag input during POST keeps focus in tag input`);
          await page.keyboard.press('Escape');
        }

        // 7. Delete top-level comments: next sibling, previous sibling, and last comment -> empty state + textarea (or heading on phone tap)
        while (await sec.locator('.comments-body > ul.comments > li.comment [data-cdel]').count()) {
          const countBefore = await sec.locator('.comments-body > ul.comments > li.comment').count();
          const firstDel = sec.locator('.comments-body > ul.comments > li.comment [data-cdel]').first();
          await firstDel.focus();
          await page.keyboard.press('Enter');
          await page.locator('dialog[open] .choice', { hasText: 'Delete' }).press('Enter');
          await until(page, (n) => document.querySelectorAll('#icomments .comments-body > ul.comments > li.comment').length < n, 'comment removed', countBefore);
          check(await page.evaluate(() => document.activeElement !== document.body && document.querySelector('#icomments').contains(document.activeElement)), `${at}: deleting top-level comment keeps focus inside #icomments (remaining ${countBefore - 1})`);
        }
        // Now only Ann's comment remains; verify deleting the very last top-level comment
        topThread = [{ post: post(ME, '0034LAST'), id: '0034LAST', author: ME, name: 'Me', content: 'Only mine', at: Date.now(), replies: 0, mine: true, parent: fx.SONG }];
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        await sec.locator('li.comment', { hasText: 'Only mine' }).waitFor();
        await sec.locator('li.comment [data-cdel]').focus();
        await page.keyboard.press('Enter');
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).press('Enter');
        await sec.locator('.comments-body > p', { hasText: 'No comments yet.' }).waitFor();
        check((await sec.locator('.comments-body > ul.comments').count()) === 0, `${at}: deleting last top-level comment replaces empty ul with "No comments yet."`);
        check(await page.evaluate(() => document.activeElement?.matches('#icomments .comments-body > form.comment-form textarea')), `${at}: deleting last top-level comment via keyboard focuses comment textarea`);

        // 7b. Comment deleted while the whole item page is drawn again disappears and moves focus cleanly
        topThread = [
          { post: post(ME, '0034REDRAW1'), id: '0034REDRAW1', author: ME, name: 'Me', content: 'Redraw delete me', at: Date.now(), replies: 0, mine: true, parent: fx.SONG },
          { post: post(THEM, '0034REDRAW2'), id: '0034REDRAW2', author: THEM, name: 'Ann', content: 'Stay listed', at: Date.now() - 1000, replies: 0, mine: false, parent: fx.SONG },
        ];
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        await sec.locator('li.comment', { hasText: 'Redraw delete me' }).waitFor();
        await sec.locator('li.comment', { hasText: 'Redraw delete me' }).locator('[data-cdel]').focus();
        let releaseRedrawDel; delGate = new Promise((res) => { releaseRedrawDel = res; });
        await page.keyboard.press('Enter');
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).press('Enter');
        await until(page, () => [...document.querySelectorAll('#icomments [data-cdel]')].some((b) => b.getAttribute('aria-disabled') === 'true' && !document.querySelector('dialog[open]')), 'redraw delete in flight');
        const readsPre = getsAsked;
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); });
        await redrawPage();
        await until(page, () => document.querySelector('#icomments') && document.querySelector('#icomments') !== window.__oldSec && document.querySelectorAll('#icomments li.comment').length === 2, 'full redraw listed comments before DELETE finished');
        const countAfterRedraw = await page.evaluate(() => document.querySelectorAll('#icomments li.comment').length);
        check(countAfterRedraw === 2 && getsAsked > readsPre, `${at}: full-page redraw ran while DELETE was in flight (${getsAsked - readsPre} GET)`);
        releaseRedrawDel(); delGate = null;
        await until(page, () => document.querySelectorAll('#icomments li.comment').length === 1, 'deleted comment removed from redrawn section');
        check(await page.evaluate(() => !document.querySelector('#icomments').textContent.includes('Redraw delete me') && document.activeElement !== document.body && document.querySelector('#icomments').contains(document.activeElement)), `${at}: deleted comment stays gone after full-page redraw and keeps focus inside #icomments`);

        // Also when the redrawn section's GET /comments started BEFORE DELETE finished and answered AFTER DELETE finished
        topThread = [
          { post: post(ME, '0034LATE'), id: '0034LATE', author: ME, name: 'Me', content: 'Late read delete', at: Date.now(), replies: 0, mine: true, parent: fx.SONG },
        ];
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        await sec.locator('li.comment', { hasText: 'Late read delete' }).waitFor();
        await sec.locator('li.comment [data-cdel]').focus();
        let releaseLateDel; delGate = new Promise((res) => { releaseLateDel = res; });
        await page.keyboard.press('Enter');
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).press('Enter');
        await until(page, () => [...document.querySelectorAll('#icomments [data-cdel]')].some((b) => b.getAttribute('aria-disabled') === 'true' && !document.querySelector('dialog[open]')), 'late delete in flight');
        let releaseLateGet; getGate = new Promise((res) => { releaseLateGet = res; });
        const lateReadsPre = getsAsked;
        await redrawPage();
        for (let k = 0; k < 200 && getsAsked === lateReadsPre; k++) await sleep(40);
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; }); // (the last delete's words)
        releaseLateDel(); delGate = null;
        await page.locator('.toast', { hasText: 'Comment deleted' }).waitFor();
        releaseLateGet(); getGate = null;
        await sec.locator('.comments-body > p', { hasText: 'No comments yet.' }).waitFor();
        check(getsAsked > lateReadsPre && await page.evaluate(() => !document.querySelector('#icomments li.comment') && document.activeElement?.matches('#icomments .comments-body > form.comment-form textarea')), `${at}: stale GET /comments answering after DELETE does not resurrect deleted comment and moves focus to textarea`);

        // The page drawn once more while that read still waits: the focus still gets its place
        topThread = [{ post: post(ME, '0034TWICE'), id: '0034TWICE', author: ME, name: 'Me', content: 'Drawn twice', at: Date.now(), replies: 0, mine: true, parent: fx.SONG }];
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        await sec.locator('li.comment', { hasText: 'Drawn twice' }).waitFor();
        await sec.locator('li.comment [data-cdel]').focus();
        let releaseTwiceDel; delGate = new Promise((res) => { releaseTwiceDel = res; });
        await page.keyboard.press('Enter');
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).press('Enter');
        await until(page, () => [...document.querySelectorAll('#icomments [data-cdel]')].some((b) => b.getAttribute('aria-disabled') === 'true' && !document.querySelector('dialog[open]')), 'delete before two redraws in flight');
        let releaseTwiceGet; getGate = new Promise((res) => { releaseTwiceGet = res; });
        const nextRead = async () => { const n = getsAsked; await redrawPage(); for (let k = 0; k < 200 && getsAsked === n; k++) await sleep(40); return getsAsked > n; };
        const readOnce = await nextRead();
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        releaseTwiceDel(); delGate = null;
        await page.locator('.toast', { hasText: 'Comment deleted' }).waitFor();
        const readTwice = await nextRead();
        releaseTwiceGet(); getGate = null;
        await sec.locator('.comments-body > p', { hasText: 'No comments yet.' }).waitFor();
        check(readOnce && readTwice && await page.evaluate(() => !document.querySelector('#icomments li.comment') && !!document.activeElement?.matches('#icomments .comments-body > form.comment-form textarea')), `${at}: a delete with the page drawn twice meanwhile still moves the focus to the comment box`);

        // 7c. Top-level comment posted while the page is drawn again appears in the live section and moves focus cleanly
        topThread = [
          { post: post(THEM, '0034C'), id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 0, mine: false, parent: fx.SONG },
        ];
        annReplies = [];
        myReview = null;
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        await sec.locator('li.comment', { hasText: 'First comment' }).waitFor();
        await topBox.fill('Redraw post me');
        await topBtn.focus();
        let releaseRedrawPost; postGate = new Promise((res) => { releaseRedrawPost = res; });
        await page.keyboard.press('Enter');
        await until(page, () => document.querySelector('#icomments .comments-body > form.comment-form button')?.getAttribute('aria-disabled') === 'true', 'redraw POST in flight');
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); });
        await redrawPage();
        await until(page, () => document.querySelector('#icomments') && document.querySelector('#icomments') !== window.__oldSec && document.querySelectorAll('#icomments li.comment').length === 1, 'full redraw settled before POST finished');
        releaseRedrawPost(); postGate = null;
        await sec.locator('li.comment', { hasText: 'Redraw post me' }).waitFor();
        check(await page.evaluate(() => !!document.querySelector('#icomments li.comment') && document.querySelector('#icomments').textContent.includes('Redraw post me') && document.activeElement?.matches('#icomments .comments-body > form.comment-form textarea')), `${at}: comment posted while page redraws appears in live section and moves focus to textarea`);

        // 7d. Reply posted while the page is drawn again updates the live section and moves focus to replies
        const annRedraw = sec.locator('li.comment', { hasText: 'First comment' });
        await annRedraw.locator(':scope > .toolbar [data-creply]').click();
        const rRedrawForm = annRedraw.locator(':scope > .comment-sub > form.comment-form');
        await rRedrawForm.locator('textarea').fill('Redraw reply me');
        await rRedrawForm.locator('button').focus();
        let releaseRedrawReply; postGate = new Promise((res) => { releaseRedrawReply = res; });
        await page.keyboard.press('Enter');
        await until(page, () => document.querySelector('#icomments .comment-sub form.comment-form button')?.getAttribute('aria-disabled') === 'true', 'redraw reply POST in flight');
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); });
        await redrawPage();
        await until(page, () => document.querySelector('#icomments') && document.querySelector('#icomments') !== window.__oldSec && document.querySelectorAll('#icomments .comments-body > ul.comments > li.comment').length === 2, 'full redraw settled before reply POST finished');
        releaseRedrawReply(); postGate = null;
        await sec.locator('li.comment', { hasText: 'First comment' }).locator('.comment-sub li.comment', { hasText: 'Redraw reply me' }).waitFor();
        check(await page.evaluate(() => {
          const li = [...document.querySelectorAll('#icomments .comments-body > ul.comments > li.comment')].find((x) => x.textContent.includes('First comment'));
          return !li?.querySelector(':scope > .comment-sub > form.comment-form') && document.activeElement === li?.querySelector(':scope > .toolbar [data-creplies]');
        }), `${at}: reply posted while page redraws closes form, opens replies on live section, and focuses replies button`);

        // 7e. Reply submit removes its form before reading replies: a star's deferred redraw waits for that read, so the new reply shows
        // (the redraw after it closes the replies, as any does; the count stays)
        await annRedraw.locator(':scope > .toolbar [data-creply]').click();
        const rStarForm = annRedraw.locator(':scope > .comment-sub > form.comment-form');
        await rStarForm.locator('textarea').fill('Reply while rated');
        await page.click('#stars [data-rate="8"]');
        await until(page, () => document.querySelector('#ratingval')?.textContent === '4 of 5', 'star rating updated while typing reply');
        let releaseReplyGet; replyGetGate = new Promise((res) => { releaseReplyGet = res; });
        await rStarForm.locator('button').focus();
        await page.keyboard.press('Enter');
        await until(page, () => !document.querySelector('#icomments .comment-sub > form.comment-form'), 'reply form removed and reply GET in flight');
        const itemAtRead = itemAsked; const topReadsAtRead = getsAsked;
        await page.evaluate(() => new Promise((r) => { setTimeout(r, 600); })); // (the page's own timer: past two looks of the waiting redraw, 250 ms each)
        check(itemAsked === itemAtRead && getsAsked === topReadsAtRead, `${at}: star redraw waits while post-submit reply GET is in flight (${itemAsked - itemAtRead} item, ${getsAsked - topReadsAtRead} top comments)`);
        // (seen by the page itself: the redraw may come 250 ms later)
        await page.evaluate(() => {
          window.__replySeen = null; const old = window.__oldSec = document.querySelector('#icomments');
          new MutationObserver(() => { const li = [...old.querySelectorAll('.comment-sub li.comment')].find((x) => x.textContent.includes('Reply while rated')); if (li && !window.__replySeen) setTimeout(() => { const b = li.parentElement.closest('li.comment')?.querySelector(':scope > .toolbar [data-creplies]'); window.__replySeen = window.__replySeen || (b ? b.getAttribute('aria-expanded') : 'no button'); }, 0); }).observe(old, { childList: true, subtree: true });
        });
        releaseReplyGet(); replyGetGate = null;
        await until(page, () => !!window.__replySeen, 'the new reply listed before the redraw');
        const replySeen = await page.evaluate(() => window.__replySeen);
        check(replySeen === 'true', `${at}: the new reply shows, its list open (${replySeen})`);
        await until(page, () => { const s = document.querySelector('#icomments'); return s && s !== window.__oldSec && !!s.querySelector('li.comment'); }, 'the star drawn after the reply');
        check(itemAsked > itemAtRead && await page.evaluate(() => document.querySelector('#ratingval')?.textContent === '4 of 5'), `${at}: deferred star redraw runs once post-submit reply read completes`);
        check(await annRedraw.locator(':scope > .toolbar [data-creplies]').textContent().then((s) => s.trim() === '2 replies'), `${at}: deferred star redraw keeps updated 2 replies count`);

        // 7f. Reply posted across two redraws while GET /comments is still loading waits for the final section, and focuses Try again if that GET fails
        await annRedraw.locator(':scope > .toolbar [data-creply]').click();
        const rDoubleForm = annRedraw.locator(':scope > .comment-sub > form.comment-form');
        await rDoubleForm.locator('textarea').fill('Reply across two redraws');
        await rDoubleForm.locator('button').focus();
        let releaseDoublePost; postGate = new Promise((res) => { releaseDoublePost = res; });
        await page.keyboard.press('Enter');
        await until(page, () => document.querySelector('#icomments .comment-sub form.comment-form button')?.getAttribute('aria-disabled') === 'true', 'double redraw reply POST in flight');
        let releaseDoubleGet; getGate = new Promise((res) => { releaseDoubleGet = res; });
        const readsBeforeDouble = getsAsked;
        await redrawPage();
        for (let k = 0; k < 200 && getsAsked === readsBeforeDouble; k++) await sleep(40);
        await redrawPage();
        for (let k = 0; k < 200 && getsAsked === readsBeforeDouble + 1; k++) await sleep(40);
        check(getsAsked === readsBeforeDouble + 2, `${at}: both redraws read the comments, no answer yet (${getsAsked - readsBeforeDouble})`);
        releaseDoublePost(); postGate = null;
        await page.locator('.toast', { hasText: 'Reply posted' }).waitFor();
        releaseDoubleGet(); getGate = null;
        await sec.locator('li.comment', { hasText: 'First comment' }).locator('.comment-sub li.comment', { hasText: 'Reply across two redraws' }).waitFor();
        check(await page.evaluate(() => {
          const li = [...document.querySelectorAll('#icomments .comments-body > ul.comments > li.comment')].find((x) => x.textContent.includes('First comment'));
          return document.activeElement === li?.querySelector(':scope > .toolbar [data-creplies]');
        }), `${at}: reply posted across two in-flight redraws opens replies on final live section and focuses replies button`);

        await annRedraw.locator(':scope > .toolbar [data-creply]').click();
        const rFailGetForm = annRedraw.locator(':scope > .comment-sub > form.comment-form');
        await rFailGetForm.locator('textarea').fill('Reply on failing redraw');
        await rFailGetForm.locator('button').focus();
        let releaseFailGetPost; postGate = new Promise((res) => { releaseFailGetPost = res; });
        await page.keyboard.press('Enter');
        await until(page, () => document.querySelector('#icomments .comment-sub form.comment-form button')?.getAttribute('aria-disabled') === 'true', 'failing redraw reply POST in flight');
        failGet = true;
        await redrawPage();
        await sec.locator('[data-cagain]').waitFor();
        releaseFailGetPost(); postGate = null;
        await page.locator('.toast', { hasText: 'Reply posted' }).waitFor();
        await until(page, () => document.activeElement?.matches('#icomments [data-cagain]'), 'focus moved to Try again');
        check(await page.evaluate(() => document.activeElement?.matches('#icomments [data-cagain]')), `${at}: reply posted when redrawn comments GET failed moves focus to Try again`);
        failGet = false;

        // 7g. A post that fails after the page was drawn again: the text is still in the new box, and the focus on its Post
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        await sec.locator('li.comment', { hasText: 'First comment' }).waitFor();
        await topBox.fill('Fails after a redraw');
        await topBtn.focus();
        let releaseLateFail; postGate = new Promise((res) => { releaseLateFail = res; }); failPost = true;
        await page.keyboard.press('Enter');
        await until(page, () => document.querySelector('#icomments .comments-body > form.comment-form button')?.getAttribute('aria-disabled') === 'true', 'POST that will fail in flight');
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); document.querySelector('#toast').textContent = ''; });
        await redrawPage();
        await until(page, () => document.querySelector('#icomments') && document.querySelector('#icomments') !== window.__oldSec && !!document.querySelector('#icomments li.comment'), 'page drawn again before the failed POST answered');
        releaseLateFail(); postGate = null;
        await page.locator('.toast', { hasText: 'Homeserver busy' }).waitFor();
        const lateFail = await page.evaluate(() => { const f = document.querySelector('#icomments .comments-body > form.comment-form'); const b = f?.querySelector('button'); return { text: f?.elements.content.value, off: !!b?.disabled, on: document.activeElement === b }; });
        check(lateFail.text === 'Fails after a redraw' && !lateFail.off && lateFail.on, `${at}: a post that fails after a redraw keeps its text and moves the focus to the new Post (${JSON.stringify(lateFail)})`);
        // (and with the new section's comments still being read when it fails: once they are)
        await topBtn.focus();
        postGate = new Promise((res) => { releaseLateFail = res; });
        await page.keyboard.press('Enter');
        await until(page, () => document.querySelector('#icomments .comments-body > form.comment-form button')?.getAttribute('aria-disabled') === 'true', 'second POST that will fail in flight');
        let releaseLastGet; getGate = new Promise((res) => { releaseLastGet = res; });
        const readsBeforeLate = getsAsked;
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        await redrawPage();
        for (let k = 0; k < 200 && getsAsked === readsBeforeLate; k++) await sleep(40);
        releaseLateFail(); postGate = null;
        await page.locator('.toast', { hasText: 'Homeserver busy' }).waitFor();
        const boxYet = await page.evaluate(() => !!document.querySelector('#icomments .comments-body > form.comment-form'));
        releaseLastGet(); getGate = null;
        await until(page, () => !!document.querySelector('#icomments li.comment'), 'the comments after the failed POST');
        await page.waitForFunction(() => document.activeElement === document.querySelector('#icomments .comments-body > form.comment-form button'), null, { timeout: 3000 }).catch(() => {});
        check(!boxYet && await page.evaluate(() => document.activeElement === document.querySelector('#icomments .comments-body > form.comment-form button') && document.activeElement.form.elements.content.value === 'Fails after a redraw'), `${at}: a post that fails while the redrawn comments are read moves the focus to the new Post once they show (box there before: ${boxYet})`);
        failPost = false; await topBox.fill('');

        if (mobile) {
          topThread = [{ post: post(ME, '0034LASTTAP'), id: '0034LASTTAP', author: ME, name: 'Me', content: 'Only mine tap', at: Date.now(), replies: 0, mine: true, parent: fx.SONG }];
          await fx.go(page, '/playlists');
          await fx.go(page, '/song/lib-1');
          await sec.locator('li.comment', { hasText: 'Only mine tap' }).waitFor();
          await sec.locator('li.comment [data-cdel]').tap();
          await page.locator('dialog[open] .choice', { hasText: 'Delete' }).tap();
          await sec.locator('.comments-body > p', { hasText: 'No comments yet.' }).waitFor();
          check(await page.evaluate(() => document.activeElement?.matches('#icomments h3[data-navfocus]')), `${at}: deleting last top-level comment by tap focuses Comments heading (not textarea)`);
        }

        await sec.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS, `after-comments-focus-${at}.png`) });
        check(state.errors.length === 0, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} FAIL` : 'comments-focus: ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
