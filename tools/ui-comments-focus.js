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
      let indexedTop = true;
      let failReplyGet = false; let staleReplyGet = false;
      let hangReplyGet = false;
      let failPost = false;
      let failDel = false;
      let postsSent = 0;
      let getsAsked = 0; // (reads of the comments of this page, not of replies)
      let postGetsAsked = 0;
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
          if (!p) getsAsked++; else postGetsAsked++;
          if (p && hangReplyGet) return new Promise(() => {}); // (hung until page/request aborts)
          const snapTop = topThread; const snapReplies = annReplies;
          if (p && replyGetGate) await replyGetGate;
          if (!p && getGate) await getGate;
          if (failGet || (p && failReplyGet)) return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Nexus unavailable' }) });
          if (p) return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(staleReplyGet ? { parent: p, indexed: false, comments: [] } : { parent: p, indexed: true, comments: snapReplies }) });
          return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ parent: fx.SONG, indexed: indexedTop, comments: snapTop }) });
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
        const postGetsAfterStar = postGetsAsked;
        check(itemAsked > itemAtRead && await page.evaluate(() => document.querySelector('#ratingval')?.textContent === '4 of 5'), `${at}: deferred star redraw runs once post-submit reply read completes`);
        check(await annRedraw.locator(':scope > .toolbar [data-creplies]').textContent().then((s) => s.trim() === '2 replies'), `${at}: deferred star redraw keeps updated 2 replies count`);
        check(await annRedraw.locator('.comment-sub li.comment', { hasText: 'Reply while rated' }).isVisible() && (await annRedraw.locator(':scope > .toolbar [data-creplies]').getAttribute('aria-expanded')) === 'true', `${at}: deferred star redraw keeps open replies thread visible`);
        // (no extra GET /comments?post= fired by the star redraw)
        await page.evaluate(() => new Promise((r) => setTimeout(r, 80)));
        check(postGetsAsked === postGetsAfterStar, `${at}: redraw reopens replies from cache without extra /comments?post= reads (${postGetsAsked - postGetsAfterStar})`);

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

        // 7h. cs._replies vs old replies: typing a nested reply inside the redrawn list while cs._replies is in flight preserves draft and focus
        topThread = [
          { post: post(THEM, '0034C'), id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 1, mine: false, parent: fx.SONG },
        ];
        annReplies = [
          { post: post(ME, '0034R1'), id: '0034R1', author: ME, name: 'Me', content: 'First reply', at: Date.now() - 30000, replies: 0, mine: true, parent: post(THEM, '0034C') },
        ];
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        const annH = sec.locator('li.comment', { hasText: 'First comment' });
        await annH.locator('[data-creplies]').click();
        await annH.locator('.comment-replies li.comment', { hasText: 'First reply' }).waitFor();
        await annH.locator(':scope > .toolbar [data-creply]').click();
        await annH.locator(':scope > .comment-sub > form.comment-form textarea').fill('Outer redrawn reply');
        let releaseHPost; postGate = new Promise((res) => { releaseHPost = res; });
        await annH.locator(':scope > .comment-sub > form.comment-form button').focus();
        await page.keyboard.press('Enter');
        await until(page, () => document.querySelector('#icomments .comment-sub form.comment-form button')?.getAttribute('aria-disabled') === 'true', '7h POST in flight');
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); });
        await redrawPage();
        await until(page, () => document.querySelector('#icomments') && document.querySelector('#icomments') !== window.__oldSec && !!document.querySelector('#icomments .comment-replies li.comment'), '7h redrawn section kept First reply open');
        let releaseHReplyGet; replyGetGate = new Promise((res) => { releaseHReplyGet = res; });
        const postGetsPreH = postGetsAsked;
        releaseHPost(); postGate = null;
        for (let k = 0; k < 200 && postGetsAsked === postGetsPreH; k++) await sleep(40);
        // Type a reply to First reply inside the live redrawn section while cs._replies is still in flight
        const childH = sec.locator('.comment-replies li.comment', { hasText: 'First reply' });
        await childH.locator(':scope > .toolbar [data-creply]').click();
        const nestedBoxH = childH.locator(':scope > .comment-sub > form.comment-form textarea');
        await nestedBoxH.focus();
        await nestedBoxH.fill('Nested live draft');
        await nestedBoxH.evaluate((t) => t.setSelectionRange(6, 6));
        releaseHReplyGet(); replyGetGate = null;
        await sec.locator('.comment-replies li.comment', { hasText: 'Outer redrawn reply' }).waitFor();
        const keepNested = await page.evaluate(() => {
          const a = document.activeElement;
          return {
            inBox: !!a && a.matches('.comment-replies form.comment-form textarea'),
            val: a?.value || '',
            sel: a ? [a.selectionStart, a.selectionEnd] : null,
          };
        });
        check(keepNested.inBox && keepNested.val === 'Nested live draft' && keepNested.sel[0] === 6 && keepNested.sel[1] === 6, `${at}: cs._replies preserves nested reply draft, focus, and cursor on live redrawn section (${JSON.stringify(keepNested)})`);

        // 7i. Regression guard (pre-existing typing && !replyTo fallback): reply-to-reply failing after a redraw removed its thread moves focus to section heading, never top-level comment box
        const nestedBtnH = sec.locator('.comment-replies li.comment', { hasText: 'First reply' }).locator(':scope > .comment-sub > form.comment-form button');
        await nestedBtnH.focus();
        failPost = true;
        let releaseNestedFail; postGate = new Promise((res) => { releaseNestedFail = res; });
        await page.keyboard.press('Enter');
        await until(page, () => document.querySelector('#icomments .comment-replies form.comment-form button')?.getAttribute('aria-disabled') === 'true', '7i nested POST in flight');
        topThread = [{ post: post(ME, '0034OTHER'), id: '0034OTHER', author: ME, name: 'Me', content: 'Remaining comment', at: Date.now(), replies: 0, mine: true, parent: fx.SONG }];
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); document.querySelector('#toast').textContent = ''; });
        await redrawPage();
        await until(page, () => document.querySelector('#icomments') && document.querySelector('#icomments') !== window.__oldSec && document.querySelectorAll('#icomments li.comment').length === 1, '7i redraw removed parent thread');
        releaseNestedFail(); postGate = null;
        await page.locator('.toast.error', { hasText: 'Homeserver busy' }).waitFor();
        await until(page, () => document.activeElement?.matches('#icomments h3[data-navfocus]'), '7i focus moved to Comments heading');
        check(await page.evaluate(() => document.activeElement?.matches('#icomments h3[data-navfocus]') && !document.activeElement?.matches('textarea')), `${at}: failed nested reply whose thread closed on redraw focuses Comments heading, not comment box`);
        failPost = false;

        // 7j. show() started BEFORE POST sees another reply (+1), POST succeeds (+1), and follow-up GET /comments?post= fails -> count increments to +2
        topThread = [
          { post: post(THEM, '0034C'), id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 1, mine: false, parent: fx.SONG },
        ];
        annReplies = [
          { post: post(ME, '0034R1'), id: '0034R1', author: ME, name: 'Me', content: 'First reply', at: Date.now() - 30000, replies: 0, mine: true, parent: post(THEM, '0034C') },
        ];
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        const annJ = sec.locator('li.comment', { hasText: 'First comment' });
        await annJ.locator('[data-creply]').click();
        await annJ.locator(':scope > .comment-sub > form.comment-form textarea').fill('Count across pre-POST redraw');
        // Start show() (GET /comments?uri=) BEFORE reply POST is sent via a top-level comment post, with another reply already on topThread
        topThread = topThread.map((x) => (x.id === '0034C' ? { ...x, replies: 2 } : x));
        await topBox.fill('Refresh thread');
        let releasePreGet; getGate = new Promise((res) => { releasePreGet = res; });
        const readsPreJ = getsAsked;
        await topBtn.click();
        await page.locator('.toast', { hasText: 'Comment posted' }).waitFor();
        for (let k = 0; k < 200 && getsAsked === readsPreJ; k++) await sleep(40);
        // Submit reply POST while that earlier GET /comments?uri= is in flight, and fail the post-POST GET /comments?post=
        failReplyGet = true;
        let releasePrePost; postGate = new Promise((res) => { releasePrePost = res; });
        await annJ.locator(':scope > .comment-sub > form.comment-form button').click();
        await until(page, () => document.querySelector('#icomments .comment-sub form.comment-form button')?.getAttribute('aria-disabled') === 'true', '7j POST in flight');
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        releasePreGet(); getGate = null;
        await until(page, () => document.querySelector('#icomments [data-creplies]')?.textContent.trim() === '2 replies', 'pre-POST redraw drew 2 replies');
        releasePrePost(); postGate = null;
        await page.locator('.toast.error', { hasText: 'Nexus unavailable' }).waitFor();
        check((await sec.locator('li.comment', { hasText: 'First comment' }).locator(':scope > .toolbar [data-creplies]').textContent()).trim() === '3 replies', `${at}: reply posted after pre-POST redraw + failed replies GET still counts 3 replies (${(await sec.locator('li.comment', { hasText: 'First comment' }).locator(':scope > .toolbar [data-creplies]').textContent()).trim()})`);
        failReplyGet = false;

        // 7k. Deleting 1 of 2 replies (and last reply) while GET /comments?uri= is in flight does not restore stale pre-delete count
        topThread = [
          { post: post(THEM, '0034C'), id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 2, mine: false, parent: fx.SONG },
        ];
        annReplies = [
          { post: post(ME, '0034R1'), id: '0034R1', author: ME, name: 'Me', content: 'Reply one', at: Date.now() - 30000, replies: 0, mine: true, parent: post(THEM, '0034C') },
          { post: post(ME, '0034R2'), id: '0034R2', author: ME, name: 'Me', content: 'Reply two', at: Date.now() - 20000, replies: 0, mine: true, parent: post(THEM, '0034C') },
        ];
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        const annK = sec.locator('li.comment', { hasText: 'First comment' });
        await annK.locator('[data-creplies]').click();
        await annK.locator('.comment-replies li.comment', { hasText: 'Reply two' }).waitFor();
        let releaseKGet; getGate = new Promise((res) => { releaseKGet = res; });
        const readsPreK = getsAsked;
        await topBox.fill('Refresh K1');
        await topBtn.click();
        await page.locator('.toast', { hasText: 'Comment posted' }).waitFor();
        for (let k = 0; k < 200 && getsAsked === readsPreK; k++) await sleep(40);
        // Delete Reply one while GET /comments?uri= (with stale replies: 2) is in flight
        let releaseKDel; delGate = new Promise((res) => { releaseKDel = res; });
        await annK.locator('.comment-replies li.comment', { hasText: 'Reply one' }).locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        releaseKDel(); delGate = null;
        await page.locator('.toast', { hasText: 'Comment deleted' }).waitFor();
        releaseKGet(); getGate = null;
        await until(page, () => document.querySelector('#icomments li.comment') && document.querySelectorAll('#icomments .comment-replies li.comment').length === 1 && document.querySelector('#icomments [data-creplies]')?.textContent.trim() === '1 reply', '7k kept 1 reply after stale GET');
        check((await sec.locator('li.comment', { hasText: 'First comment' }).locator(':scope > .toolbar [data-creplies]').textContent()).trim() === '1 reply', `${at}: deleting 1 of 2 replies during in-flight GET /comments?uri= keeps 1 reply`);
        // Also delete the last reply while another GET /comments?uri= (with stale replies: 1) is in flight
        let releaseKGet2; getGate = new Promise((res) => { releaseKGet2 = res; });
        const readsPreK2 = getsAsked;
        await topBox.fill('Refresh K2');
        await topBtn.click();
        await page.locator('.toast', { hasText: 'Comment posted' }).waitFor();
        for (let k = 0; k < 200 && getsAsked === readsPreK2; k++) await sleep(40);
        await sec.locator('li.comment', { hasText: 'First comment' }).locator('.comment-replies li.comment', { hasText: 'Reply two' }).locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await sec.locator('li.comment', { hasText: 'First comment' }).locator('.comment-sub p', { hasText: 'No replies yet.' }).waitFor();
        releaseKGet2(); getGate = null;
        await until(page, () => document.querySelector('#icomments li.comment[data-cpost]') && [...document.querySelectorAll('#icomments li.comment')].some((x) => x.textContent.includes('Refresh K2')) && !document.querySelector('#icomments [data-creplies]'), '7k kept 0 replies after stale GET');
        check((await sec.locator('li.comment', { hasText: 'First comment' }).locator(':scope > .toolbar [data-creplies]').count()) === 0, `${at}: deleting last reply during in-flight GET /comments?uri= keeps 0 replies (no phantom button)`);

        // 7l. Redraw seeing a higher count marks cached replies stale; navigating away and back clears openReplies/replyCache
        topThread = [
          { post: post(THEM, '0034C'), id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 1, mine: false, parent: fx.SONG },
        ];
        annReplies = [
          { post: post(ME, '0034R1'), id: '0034R1', author: ME, name: 'Me', content: 'Reply one', at: Date.now() - 30000, replies: 0, mine: true, parent: post(THEM, '0034C') },
        ];
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        await sec.locator('li.comment', { hasText: 'First comment' }).locator('[data-creplies]').click();
        await sec.locator('.comment-replies li.comment', { hasText: 'Reply one' }).waitFor();
        // Another person's reply arrives before a redraw
        topThread = [{ ...topThread[0], replies: 2 }];
        annReplies = [...annReplies, { post: post(THEM, '0034R2'), id: '0034R2', author: THEM, name: 'Ann', content: 'New reply on server', at: Date.now(), replies: 0, mine: false, parent: post(THEM, '0034C') }];
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); });
        await redrawPage();
        await until(page, () => document.querySelector('#icomments') && document.querySelector('#icomments') !== window.__oldSec && document.querySelector('#icomments [data-creplies]')?.textContent.trim() === '2 replies', '7l redrawn with higher count');
        // Collapse and re-open fetches the new reply because was > now marked cached replies stale
        const btnL = sec.locator('li.comment', { hasText: 'First comment' }).locator(':scope > .toolbar [data-creplies]');
        await btnL.click();
        await btnL.click();
        await sec.locator('.comment-replies li.comment', { hasText: 'New reply on server' }).waitFor();
        check(true, `${at}: redraw seeing a higher count allows next toggle to load new replies`);
        // Navigate in-app to /playlists and back -> clears openReplies/replyCache so thread starts closed with fresh data
        await page.evaluate(() => { document.querySelector('[data-view="playlists"]')?.click(); });
        await page.waitForFunction(() => !document.querySelector('#icomments'));
        await page.goBack();
        await sec.locator('li.comment', { hasText: 'First comment' }).waitFor();
        check((await sec.locator('li.comment', { hasText: 'First comment' }).locator(':scope > .toolbar [data-creplies]').getAttribute('aria-expanded')) === 'false', `${at}: navigating away and back resets openReplies so thread starts closed`);

        // 7m. Nested reply counts in parent replyCache stay accurate across redraws (delete & post+collapse)
        const NEST_P = post(THEM, '0034C');
        const NEST_R1 = post(ME, '0034R1');
        let nestedReplies = [
          { post: post(ME, '0034RR1'), id: '0034RR1', author: ME, name: 'Me', content: 'Grandchild one', at: Date.now() - 10000, replies: 0, mine: true, parent: NEST_R1 },
          { post: post(ME, '0034RR2'), id: '0034RR2', author: ME, name: 'Me', content: 'Grandchild two', at: Date.now() - 5000, replies: 0, mine: true, parent: NEST_R1 },
        ];
        topThread = [{ post: NEST_P, id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 1, mine: false, parent: fx.SONG }];
        annReplies = [{ post: NEST_R1, id: '0034R1', author: ME, name: 'Me', content: 'Reply one', at: Date.now() - 30000, replies: 2, mine: true, parent: NEST_P }];
        await page.route(/\/v1\/comments\?post=/, async (r) => {
          const u = new URL(r.request().url());
          if (r.request().method() === 'GET' && u.searchParams.get('post') === NEST_R1) {
            return r.fulfill({ json: { parent: NEST_R1, indexed: true, comments: nestedReplies } });
          }
          return r.fallback();
        });
        await page.route(/\/v1\/comments\?post=.*0034RR/, async (r) => {
          if (r.request().method() === 'DELETE') {
            const target = new URL(r.request().url()).searchParams.get('post');
            nestedReplies = nestedReplies.filter((x) => x.post !== target);
            return r.fulfill({ json: { deleted: 1 } });
          }
          return r.fallback();
        });
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        const cM = sec.locator('li.comment', { hasText: 'First comment' });
        await cM.locator(':scope > .toolbar [data-creplies]').click();
        const r1M = cM.locator('.comment-replies li.comment', { hasText: 'Reply one' });
        await r1M.waitFor();
        await r1M.locator(':scope > .toolbar [data-creplies]').click();
        await r1M.locator('.comment-replies li.comment', { hasText: 'Grandchild one' }).waitFor();
        // Delete Grandchild one (2 -> 1), then redraw page: Reply one keeps "1 reply"
        await r1M.locator('.comment-replies li.comment', { hasText: 'Grandchild one' }).locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await page.locator('.toast', { hasText: 'Comment deleted' }).waitFor();
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); });
        await redrawPage();
        await until(page, () => document.querySelector('#icomments') && document.querySelector('#icomments') !== window.__oldSec && !!document.querySelector('#icomments .comment-replies li.comment'), '7m redrawn after nested delete');
        const r1AfterDel = sec.locator('li.comment', { hasText: 'First comment' }).locator('.comment-replies li.comment', { hasText: 'Reply one' });
        check((await r1AfterDel.locator(':scope > .toolbar [data-creplies]').textContent()).trim() === '1 reply', `${at}: nested reply delete keeps 1 reply after redraw`);
        // Post a nested reply (1 -> 2), collapse Reply one, then redraw page: Reply one keeps "2 replies"
        await r1AfterDel.locator(':scope > .toolbar [data-creply]').click();
        await r1AfterDel.locator(':scope > .comment-sub > form.comment-form textarea').fill('Grandchild three');
        nestedReplies = [...nestedReplies, { post: post(ME, '0034RR3'), id: '0034RR3', author: ME, name: 'Me', content: 'Grandchild three', at: Date.now(), replies: 0, mine: true, parent: NEST_R1 }];
        await r1AfterDel.locator(':scope > .comment-sub > form.comment-form button').click();
        await r1AfterDel.locator('.comment-replies li.comment', { hasText: 'Grandchild three' }).waitFor();
        await r1AfterDel.locator(':scope > .toolbar [data-creplies]').click();
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); });
        await redrawPage();
        await until(page, () => document.querySelector('#icomments') && document.querySelector('#icomments') !== window.__oldSec && !!document.querySelector('#icomments .comment-replies li.comment'), '7m redrawn after nested post+collapse');
        const r1AfterPost = sec.locator('li.comment', { hasText: 'First comment' }).locator('.comment-replies li.comment', { hasText: 'Reply one' });
        check((await r1AfterPost.locator(':scope > .toolbar [data-creplies]').textContent()).trim() === '2 replies' && (await r1AfterPost.locator(':scope > .toolbar [data-creplies]').getAttribute('aria-expanded')) === 'false', `${at}: collapsed nested reply keeps updated 2 replies count after redraw`);

        // 7n. Failed GET /comments?post= after a page redraw still shows its error toast
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        let releaseNReply; replyGetGate = new Promise((res) => { releaseNReply = res; });
        failReplyGet = true;
        const postGetsPreN = postGetsAsked;
        await sec.locator('li.comment', { hasText: 'First comment' }).locator(':scope > .toolbar [data-creplies]').click();
        for (let k = 0; k < 200 && postGetsAsked === postGetsPreN; k++) await sleep(40);
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); document.querySelector('#toast').textContent = ''; });
        await redrawPage();
        await until(page, () => document.querySelector('#icomments') && document.querySelector('#icomments') !== window.__oldSec && !!document.querySelector('#icomments li.comment'), '7n redrawn while replies GET in flight');
        releaseNReply(); replyGetGate = null;
        await page.locator('.toast.error', { hasText: 'Nexus unavailable' }).waitFor();
        check(true, `${at}: replies read failing after page redraw still shows error toast`);
        failReplyGet = false;

        // Also when GET /comments?post= finishes while the redrawn GET /comments?uri= is still loading
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        let releaseN2Reply; replyGetGate = new Promise((res) => { releaseN2Reply = res; });
        const postGetsPreN2 = postGetsAsked;
        await sec.locator('li.comment', { hasText: 'First comment' }).locator(':scope > .toolbar [data-creplies]').click();
        for (let k = 0; k < 200 && postGetsAsked === postGetsPreN2; k++) await sleep(40);
        let releaseN2Get; getGate = new Promise((res) => { releaseN2Get = res; });
        const readsPreN2 = getsAsked;
        await redrawPage();
        for (let k = 0; k < 200 && getsAsked === readsPreN2; k++) await sleep(40);
        await fx.landed(page, /\/comments$/, releaseN2Reply); replyGetGate = null; // (the section's own read is held: this is the replies')
        releaseN2Get(); getGate = null;
        await sec.locator('li.comment', { hasText: 'First comment' }).locator('.comment-replies li.comment', { hasText: 'Reply one' }).waitFor();
        check((await sec.locator('li.comment', { hasText: 'First comment' }).locator(':scope > .toolbar [data-creplies]').getAttribute('aria-expanded')) === 'true', `${at}: replies read settling while redrawn section loads still opens on final section`);

        // 7o. Replies read again before a redraw arrive in the section drawn after it, while a reply is typed there: the box keeps its words, the focus and the cursor
        const annRow = sec.locator('li.comment', { hasText: 'First comment' }); const annBtn = annRow.locator(':scope > .toolbar [data-creplies]');
        const newSec = async (label, ready) => { await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); }); await redrawPage(); if (ready) await until(page, () => { const s = document.querySelector('#icomments'); return !!s && s !== window.__oldSec && !!s.querySelector('.comment-replies li.comment'); }, label); };
        topThread = [{ post: NEST_P, id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 1, mine: false, parent: fx.SONG }];
        annReplies = [{ post: NEST_R1, id: '0034R1', author: ME, name: 'Me', content: 'Reply one', at: Date.now() - 30000, replies: 0, mine: true, parent: NEST_P }];
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        await annBtn.click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Reply one' }).waitFor();
        topThread = topThread.map((x) => ({ ...x, replies: 2 }));
        annReplies = [...annReplies, { post: post(THEM, '0034R2'), id: '0034R2', author: THEM, name: 'Ann', content: 'Reply that came later', at: Date.now(), replies: 0, mine: false, parent: NEST_P }];
        await newSec('7o drawn again with two replies counted', true);
        await annBtn.click(); // (closed; opened again it reads, as one more is counted than is kept)
        let releaseO; replyGetGate = new Promise((res) => { releaseO = res; }); const readsO = postGetsAsked;
        await annBtn.click();
        for (let k = 0; k < 200 && postGetsAsked === readsO; k++) await sleep(40);
        check(postGetsAsked === readsO + 1, `${at}: a thread with one reply more than is kept is read again when it is opened (${postGetsAsked - readsO})`);
        await newSec('7o drawn again while the replies are read', true);
        const rowO = annRow.locator('.comment-replies li.comment', { hasText: 'Reply one' });
        await rowO.locator(':scope > .toolbar [data-creply]').click();
        const boxO = rowO.locator(':scope > .comment-sub > form.comment-form textarea');
        await boxO.fill('Half a reply'); await boxO.evaluate((t) => t.setSelectionRange(4, 4));
        releaseO(); replyGetGate = null;
        await annRow.locator('.comment-replies li.comment', { hasText: 'Reply that came later' }).waitFor();
        const keptO = await page.evaluate(() => { const a = document.activeElement; return { box: !!a && a.matches('.comment-replies form.comment-form textarea'), val: (a && a.value) || '', at: a && a.selectionStart }; });
        check(keptO.box && keptO.val === 'Half a reply' && keptO.at === 4, `${at}: replies that arrive in the redrawn section keep the reply being typed there, its focus and cursor (${JSON.stringify(keptO)})`);
        await rowO.locator(':scope > .comment-sub > form.comment-form textarea').fill('');

        // 7p. A reply deleted while the page is drawn again (its row not on the page when the answer comes): gone from the kept thread, and not counted
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        await annBtn.click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Reply that came later' }).waitFor();
        let releasePDel; delGate = new Promise((res) => { releasePDel = res; });
        await annRow.locator('.comment-replies li.comment', { hasText: 'Reply one' }).locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        let releasePGet; getGate = new Promise((res) => { releasePGet = res; }); const readsP = getsAsked;
        await newSec('7p', false);
        for (let k = 0; k < 200 && getsAsked === readsP; k++) await sleep(40);
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        releasePDel(); delGate = null;
        await page.locator('.toast', { hasText: 'Comment deleted' }).waitFor();
        releasePGet(); getGate = null; // (this read was asked before the delete: it still counts two)
        await until(page, () => { const s = document.querySelector('#icomments'); return !!s && s !== window.__oldSec && !!s.querySelector('.comment-replies li.comment'); }, '7p thread drawn again');
        const keptP = { n: (await annBtn.textContent()).trim(), rows: await annRow.locator('.comment-replies li.comment .comment-text').allTextContents() };
        check(keptP.n === '1 reply' && keptP.rows.length === 1 && keptP.rows[0] === 'Reply that came later', `${at}: a reply deleted while the page is drawn again is neither listed nor counted (${JSON.stringify(keptP)})`);

        // 7q. A reply taken away elsewhere: the section counts fewer than are kept, so the thread is read again when it is opened, and it is gone
        const keepQ = annReplies; annReplies = [...annReplies, { post: post(THEM, '0034R3'), id: '0034R3', author: THEM, name: 'Ann', content: 'Taken away later', at: Date.now(), replies: 0, mine: false, parent: NEST_P }];
        topThread = topThread.map((x) => ({ ...x, replies: 2 }));
        await fx.go(page, '/playlists');
        await fx.go(page, '/song/lib-1');
        await annBtn.click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Taken away later' }).waitFor();
        annReplies = keepQ; topThread = topThread.map((x) => ({ ...x, replies: 1 }));
        await newSec('7q drawn again with one reply counted', true);
        await annBtn.click(); await annBtn.click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Taken away later' }).waitFor({ state: 'detached', timeout: 7000 }).catch(() => {});
        const keptQ = { n: (await annBtn.textContent()).trim(), rows: await annRow.locator('.comment-replies li.comment .comment-text').allTextContents() };
        check(keptQ.n === '1 reply' && keptQ.rows.join() === 'Reply that came later', `${at}: a reply taken away elsewhere goes when the thread is opened again (${JSON.stringify(keptQ)})`);

        // 7r. A reply posted whose read afterwards fails, drawn again before Nexus counts it: opened again, the thread is read and has it
        const visit = async (n) => { topThread = topThread.map((x) => (x.id === '0034C' ? { ...x, replies: n } : x)); await fx.go(page, '/playlists'); await fx.go(page, '/song/lib-1'); await annBtn.click(); await annRow.locator('.comment-replies li.comment').first().waitFor(); };
        const count = (n) => { topThread = topThread.map((x) => (x.id === '0034C' ? { ...x, replies: n } : x)); };
        const shows = async (n, texts) => { const s = { n: (await annBtn.textContent()).trim(), rows: await annRow.locator('.comment-replies li.comment .comment-text').allTextContents() }; return [s.n === n && s.rows.slice().sort().join('|') === texts.slice().sort().join('|'), JSON.stringify(s)]; };
        await visit(1);
        await annRow.locator(':scope > .toolbar [data-creply]').click();
        await annRow.locator(':scope > .comment-sub > form.comment-form textarea').fill('Mine, its read failed');
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        failReplyGet = true;
        await annRow.locator(':scope > .comment-sub > form.comment-form button').click();
        await page.locator('.toast.error', { hasText: 'Nexus unavailable' }).waitFor();
        failReplyGet = false; count(1);
        await newSec('7r drawn again', true);
        await annBtn.click(); await annBtn.click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Mine, its read failed' }).waitFor({ timeout: 7000 }).catch(() => {});
        const [okR, saidR] = await shows('2 replies', ['Reply that came later', 'Mine, its read failed']);
        check(okR, `${at}: a reply whose read failed is there when the thread is opened again after a redraw (${saidR})`);

        // 7s. Nexus still lists and counts a reply deleted here: it doesn't come back, and the count is that of the rows
        const lagging = annReplies;
        await annRow.locator('.comment-replies li.comment', { hasText: 'Mine, its read failed' }).locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Mine, its read failed' }).waitFor({ state: 'detached' });
        annReplies = lagging; count(2);
        await newSec('7s drawn again', true);
        const [okS1, saidS1] = await shows('1 reply', ['Reply that came later']);
        const readsS = postGetsAsked; await annBtn.click(); await annBtn.click();
        for (let k = 0; k < 200 && postGetsAsked === readsS; k++) await sleep(40);
        await until(page, () => !document.querySelector('#icomments [data-rloading]'), '7s read again');
        const [okS2, saidS2] = await shows('1 reply', ['Reply that came later']);
        check(okS1 && okS2 && postGetsAsked === readsS + 1, `${at}: a deleted reply Nexus still has stays gone, on the redraw and when the thread is read again (${saidS1}, ${saidS2})`);

        // 7w. Nexus has caught up with that delete, then someone else replies: the count is Nexus's again, and the thread is read again
        annReplies = lagging.filter((x) => x.content !== 'Mine, its read failed'); count(1); await newSec('7w Nexus has the delete', true);
        annReplies = [...annReplies, { ...lagging[0], post: post(THEM, '0034W'), id: '0034W', content: 'After the delete' }]; count(2); await newSec('7w one more', true);
        const nW = (await annBtn.textContent()).trim(); await annBtn.click(); await annBtn.click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'After the delete' }).waitFor({ timeout: 7000 }).catch(() => {});
        const [okW, saidW] = await shows('2 replies', ['Reply that came later', 'After the delete']);
        check(nW === '2 replies' && okW, `${at}: a reply that comes after a delete is counted, and there when the thread is opened again (${nW}, ${saidW})`);

        // 7x. A deleted comment that has replies: Nexus keeps it as [DELETED], and so does the page, for the replies under it
        topThread = [...topThread, { post: post(ME, '0034X'), id: '0034X', author: ME, name: 'Me', content: 'Mine with a reply', at: Date.now() - 95000, replies: 1, mine: true, parent: fx.SONG }];
        await newSec('7x drawn again with it', true);
        const rowX = sec.locator(`li.comment[data-cpost="${post(ME, '0034X')}"]`); await rowX.locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click(); await rowX.waitFor({ state: 'detached' });
        topThread = [...topThread, { post: post(ME, '0034X'), id: '0034X', author: ME, name: 'Me', content: '[DELETED]', at: Date.now() - 95000, replies: 1, mine: true, parent: fx.SONG }];
        await page.route(/\/v1\/comments\?post=/, async (r) => {
          const u = new URL(r.request().url());
          if (r.request().method() === 'GET' && u.searchParams.get('post') === post(ME, '0034X')) {
            return r.fulfill({ json: { parent: post(ME, '0034X'), indexed: true, comments: [{ post: post(THEM, '0034XR1'), id: '0034XR1', author: THEM, name: 'Ann', content: 'Reply on deleted', at: Date.now() - 1000, replies: 0, mine: false, parent: post(ME, '0034X') }] } });
          }
          return r.fallback();
        });
        await newSec('7x drawn again, deleted', true);
        await rowX.locator('[data-creplies]').click();
        const xReplyVis = await rowX.locator('.comment-replies li.comment', { hasText: 'Reply on deleted' }).waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(await rowX.count() === 1 && (await rowX.locator(':scope > .comment-text').textContent()) === '[DELETED]' && await rowX.locator('[data-creplies]').count() === 1 && xReplyVis, `${at}: a deleted comment with replies is listed as [DELETED] and its replies open`);
        topThread = topThread.filter((x) => x.id !== '0034X');
        // A comment whose own text is literally "[DELETED]" (with 0 replies) stays gone after Delete
        const litDelPost = { post: post(ME, '0034XLIT'), id: '0034XLIT', author: ME, name: 'Me', content: '[DELETED]', at: Date.now() - 94000, replies: 0, mine: true, parent: fx.SONG };
        topThread = [...topThread, litDelPost];
        await newSec('7x2 drawn with literal [DELETED]', true);
        const rowX2 = sec.locator(`li.comment[data-cpost="${post(ME, '0034XLIT')}"]`);
        await rowX2.locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await rowX2.waitFor({ state: 'detached' });
        topThread = [...topThread, litDelPost]; // Nexus still lists it after delete
        await newSec('7x2 drawn again while Nexus lags', true);
        check(await rowX2.count() === 0, `${at}: deleted comment whose own words were "[DELETED]" with 0 replies stays gone until Nexus drops it`);
        topThread = topThread.filter((x) => x.id !== '0034XLIT');

        // 7t. A read asked first and answered last, two redraws later, doesn't take the place of the newer one
        annReplies = [{ ...lagging[0], replies: 0 }]; count(1);
        await fx.go(page, '/playlists'); await fx.go(page, '/song/lib-1');
        let releaseT; replyGetGate = new Promise((res) => { releaseT = res; }); let readsT = postGetsAsked;
        await annBtn.click(); for (let k = 0; k < 200 && postGetsAsked === readsT; k++) await sleep(40);
        replyGetGate = null; annReplies = [...annReplies, { ...lagging[0], post: post(THEM, '0034T'), id: '0034T', content: 'Only in the newer answer' }]; count(2);
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); }); await redrawPage();
        await until(page, () => { const s = document.querySelector('#icomments'); return !!s && s !== window.__oldSec && !!s.querySelector('[data-creplies]'); }, '7t drawn again');
        await annBtn.click(); await annRow.locator('.comment-replies li.comment', { hasText: 'Only in the newer answer' }).waitFor();
        await newSec('7t drawn again, with the newer answer', true);
        await fx.landed(page, /\/comments$/, releaseT);
        const [okT, saidT] = await shows('2 replies', [lagging[0].content, 'Only in the newer answer']);
        check(okT, `${at}: an older read that answers last leaves the newer replies there (${saidT})`);

        // The same with the newer read failed: the older answer isn't taken for it, and the kept thread is read at the next opening
        annReplies = [{ ...lagging[0], replies: 0 }]; await visit(1); count(2); await newSec('7t kept, one more counted', true);
        await annBtn.click(); replyGetGate = new Promise((res) => { releaseT = res; }); readsT = postGetsAsked; await annBtn.click();
        for (let k = 0; k < 200 && postGetsAsked === readsT; k++) await sleep(40);
        replyGetGate = null; count(1); await newSec('7t drawn again while it is read', true);
        await annRow.locator(':scope > .toolbar [data-creply]').click(); await annRow.locator(':scope > .comment-sub > form.comment-form textarea').fill('Its read fails too');
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; }); failReplyGet = true;
        await annRow.locator(':scope > .comment-sub > form.comment-form button').click(); await page.locator('.toast.error', { hasText: 'Nexus unavailable' }).waitFor();
        failReplyGet = false; count(1); await newSec('7t drawn again after the failed read', true);
        await fx.landed(page, /\/comments$/, releaseT);
        await annBtn.click(); await annBtn.click(); await annRow.locator('.comment-replies li.comment', { hasText: 'Its read fails too' }).waitFor({ timeout: 7000 }).catch(() => {});
        const [okT2, saidT2] = await shows('2 replies', [lagging[0].content, 'Its read fails too']);
        check(okT2, `${at}: an older read that answers after a newer one failed doesn't hide the reply just posted (${saidT2})`);

        // 7u. A thread longer than one read lists: the same count keeps it, another one has it read again at the next opening
        annReplies = Array.from({ length: 20 }, (_, i) => ({ ...lagging[0], post: post(THEM, `0034U${i}`), id: `0034U${i}`, content: `Reply no. ${i}` }));
        await visit(25);
        await newSec('7u drawn again', true);
        let readsU = postGetsAsked; await annBtn.click(); await annBtn.click(); await sleep(150);
        check(postGetsAsked === readsU && (await annBtn.textContent()).trim() === '25 replies', `${at}: 20 of 25 replies kept, none read again while 25 are counted (${postGetsAsked - readsU})`);
        count(26); await newSec('7u drawn again with one more', true);
        readsU = postGetsAsked; await annBtn.click(); await annBtn.click();
        for (let k = 0; k < 100 && postGetsAsked === readsU; k++) await sleep(40);
        check(postGetsAsked === readsU + 1, `${at}: one reply more than before in a long thread: read again when it is opened (${postGetsAsked - readsU})`);

        // 7v. The focus in an empty reply box, a draft open under the comment below: the redraw doesn't put the focus in that other box
        topThread = [...topThread, { post: post(THEM, '0034V'), id: '0034V', author: THEM, name: 'Ann', content: 'Another comment', at: Date.now() - 90000, replies: 0, mine: false, parent: fx.SONG }];
        await fx.go(page, '/playlists'); await fx.go(page, '/song/lib-1');
        const otherV = sec.locator('li.comment', { hasText: 'Another comment' });
        await otherV.locator('[data-creply]').click(); await otherV.locator('form.comment-form textarea').fill('Meant for the other one');
        await annRow.locator(':scope > .toolbar [data-creply]').click();
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); }); await redrawPage();
        await until(page, () => { const s = document.querySelector('#icomments'); return !!s && s !== window.__oldSec && !!s.querySelector('.comment-sub textarea'); }, '7v drawn again');
        await sleep(200);
        const inV = await page.evaluate(() => (document.activeElement && document.activeElement.matches('textarea') ? document.activeElement.value : ''));
        check(inV !== 'Meant for the other one' && (await otherV.locator('textarea').inputValue()) === 'Meant for the other one', `${at}: a redraw doesn't move the focus from an empty reply box into another comment's reply ("${inV}")`);
        await otherV.locator('textarea').fill('');

        // 7y. Closed thread whose reply (or all replies) was deleted stays at the lowered count across redraws while Nexus lags
        topThread = [{ post: NEST_P, id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 2, mine: false, parent: fx.SONG }];
        annReplies = [
          { post: post(ME, '0034Y1'), id: '0034Y1', author: ME, name: 'Me', content: 'Closed del 1', at: Date.now() - 30000, replies: 0, mine: true, parent: NEST_P },
          { post: post(ME, '0034Y2'), id: '0034Y2', author: ME, name: 'Me', content: 'Closed del 2', at: Date.now() - 20000, replies: 0, mine: true, parent: NEST_P },
        ];
        await fx.go(page, '/playlists'); await fx.go(page, '/song/lib-1');
        await annBtn.click(); await annRow.locator('.comment-replies li.comment', { hasText: 'Closed del 2' }).waitFor();
        const laggingY = annReplies;
        await annRow.locator('.comment-replies li.comment', { hasText: 'Closed del 1' }).locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Closed del 1' }).waitFor({ state: 'detached' });
        await annBtn.click(); // close thread
        annReplies = laggingY; count(2);
        await newSec('7y closed thread redraw 1', false);
        await until(page, () => { const s = document.querySelector('#icomments'); return !!s && s !== window.__oldSec && !!s.querySelector('[data-creplies]'); }, '7y closed redraw');
        const closedCount1 = (await annBtn.textContent()).trim();
        check(closedCount1 === '1 reply', `${at}: closed thread with deleted reply keeps "1 reply" across redraw (${closedCount1})`);
        // Delete the last remaining reply too, then redraw while Nexus still counts 1
        await annBtn.click(); await annRow.locator('.comment-replies li.comment', { hasText: 'Closed del 2' }).waitFor();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Closed del 2' }).locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await annRow.locator('.comment-sub p', { hasText: 'No replies yet.' }).waitFor();
        annReplies = laggingY.slice(1); count(1);
        await newSec('7y all deleted redraw', false);
        await until(page, () => { const s = document.querySelector('#icomments'); return !!s && s !== window.__oldSec && !!s.querySelector('li.comment'); }, '7y all deleted');
        check((await annBtn.count()) === 0, `${at}: closed/empty thread after deleting all replies keeps 0 count across lagging redraw (${await annBtn.count()})`);
        // Someone else replies: Nexus has dropped the deleted one meanwhile and counts 1 again. A minute on, that is a new reply
        annReplies = [{ post: post(THEM, '0034Y3'), id: '0034Y3', author: THEM, name: 'Ann', content: 'New one by Ann', at: Date.now(), replies: 0, mine: false, parent: NEST_P }];
        await page.evaluate(() => { const real = Date.now.bind(Date); Date.now = () => real() + 61000; });
        await newSec('7y a new reply', false);
        await until(page, () => { const s = document.querySelector('#icomments'); return !!s && s !== window.__oldSec && !!s.querySelector('li.comment'); }, '7y a new reply');
        const newOne = await annBtn.count() ? (await annBtn.textContent()).trim() : 'no button';
        if (newOne !== 'no button') await annBtn.click();
        const newSeen = await annRow.locator('.comment-replies li.comment', { hasText: 'New one by Ann' }).waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(newOne === '1 reply' && newSeen, `${at}: after the last reply is deleted, someone's new reply can be opened (${newOne}, ${newSeen})`);

        // 7y2. The only reply is deleted and has a reply itself: Nexus keeps it as [DELETED] and counts it, so it stays within reach at once
        const Y4 = post(ME, '0034Y4');
        annReplies = [{ post: Y4, id: '0034Y4', author: ME, name: 'Me', content: 'Mine with a reply', at: Date.now(), replies: 1, mine: true, parent: NEST_P }]; const kept4 = annReplies;
        await visit(1);
        await annRow.locator(`.comment-replies li.comment[data-cpost="${Y4}"] > .toolbar [data-cdel]`).click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await annRow.locator(`.comment-replies li.comment[data-cpost="${Y4}"]`).waitFor({ state: 'detached' });
        annReplies = kept4.map((x) => ({ ...x, content: '[DELETED]' })); count(1);
        await newSec('7y2 the only reply is a deleted one with replies', false);
        await until(page, () => { const s = document.querySelector('#icomments'); return !!s && s !== window.__oldSec && !!s.querySelector('li.comment'); }, '7y2 drawn again');
        const stub = await annBtn.count() ? (await annBtn.textContent()).trim() : 'no button';
        if (stub !== 'no button') await annBtn.click();
        const stubSeen = await annRow.locator('.comment-replies li.comment', { hasText: '[DELETED]' }).waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(stub === '1 reply' && stubSeen, `${at}: a deleted only reply that has a reply stays within reach (${stub}, ${stubSeen})`);

        // 7z. Thread of exactly 20 replies with 1 deleted keeps "19 replies" across redraw AND reopen
        annReplies = Array.from({ length: 20 }, (_, i) => ({ post: post(ME, `0034Z${i}`), id: `0034Z${i}`, author: ME, name: 'Me', content: `Twenty reply ${i}`, at: Date.now() - 20000 + i, replies: 0, mine: true, parent: NEST_P }));
        const twentyLagging = annReplies;
        await visit(20);
        await annRow.locator('.comment-replies li.comment', { hasText: 'Twenty reply 0' }).locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Twenty reply 0' }).waitFor({ state: 'detached' });
        annReplies = twentyLagging; count(20);
        await newSec('7z twenty minus one redraw', true);
        const twentyRedraw = (await annBtn.textContent()).trim();
        await annBtn.click(); await annBtn.click();
        await until(page, () => !document.querySelector('#icomments [data-rloading]'), '7z reopened');
        const twentyReopen = (await annBtn.textContent()).trim();
        const twentyRows = await annRow.locator('.comment-replies li.comment').count();
        check(twentyRedraw === '19 replies' && twentyReopen === '19 replies' && twentyRows === 19, `${at}: thread of 20 replies with 1 deleted shows "19 replies" on redraw (${twentyRedraw}) and reopen (${twentyReopen}, rows=${twentyRows})`);

        // 7z2. Thread > 20 replies (e.g. 21) with 1 or 2 deleted stays at lowered count on redraw AND reopen while Nexus lags
        const over20Lagging = Array.from({ length: 20 }, (_, i) => ({ post: post(ME, `0034Z2_${i}`), id: `0034Z2_${i}`, author: ME, name: 'Me', content: `Over20del reply ${i}`, at: Date.now() - 20000 + i, replies: 0, mine: true, parent: NEST_P }));
        annReplies = over20Lagging;
        await visit(21);
        await annRow.locator('.comment-replies li.comment', { hasText: 'Over20del reply 0' }).locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Over20del reply 0' }).waitFor({ state: 'detached' });
        annReplies = over20Lagging; count(21);
        await newSec('7z2 21 minus one redraw', true);
        const twentyOneRedraw = (await annBtn.textContent()).trim();
        await annBtn.click(); await annBtn.click();
        await until(page, () => !document.querySelector('#icomments [data-rloading]'), '7z2 reopened');
        const twentyOneReopen = (await annBtn.textContent()).trim();
        // Deleting a second loaded reply (20 -> 19 while 1 unlisted reply remains on Nexus) keeps "19 replies" across reopen
        await annRow.locator(`.comment-replies li.comment[data-cpost="${post(ME, '0034Z2_1')}"] [data-cdel]`).click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await annRow.locator(`.comment-replies li.comment[data-cpost="${post(ME, '0034Z2_1')}"]`).waitFor({ state: 'detached' });
        annReplies = over20Lagging; count(21);
        await newSec('7z2 before the reopen after the 2nd delete', true);
        const readsZ = postGetsAsked;
        await annBtn.click(); await annBtn.click();
        for (let k = 0; k < 200 && postGetsAsked === readsZ; k++) await sleep(40);
        const readZ = postGetsAsked - readsZ;
        await until(page, () => !document.querySelector('#icomments [data-rloading]'), '7z2 reopened after 2nd delete');
        const nineteenOver20Reopen = (await annBtn.textContent()).trim();
        // Whole-page redraw while Nexus still counts one deleted reply keeps "19 replies" (over20 protects unlisted reply)
        annReplies = over20Lagging.slice(1); count(20);
        await newSec('7z2 partial nexus catchup redraw', true);
        const nineteenOver20Redraw = (await annBtn.textContent()).trim();
        check(readZ === 1 && twentyOneRedraw === '20 replies' && twentyOneReopen === '20 replies' && nineteenOver20Reopen === '19 replies' && nineteenOver20Redraw === '19 replies', `${at}: thread of 21 replies with 1/2 deleted keeps lowered counts on redraw (${twentyOneRedraw}, ${nineteenOver20Redraw}) and reopen (${twentyOneReopen}, after2=${nineteenOver20Reopen})`);
        // Read again while Nexus is away (this node's own only): the reply not listed here still counts at the next redraw
        staleReplyGet = true; const readsAway = postGetsAsked;
        await annBtn.click(); await annBtn.click();
        await annRow.locator('[data-runread]').waitFor({ timeout: 8000 }).catch(() => {});
        const awayRead = postGetsAsked - readsAway; const awayNote = await annRow.locator('[data-runread]').count();
        staleReplyGet = false;
        await newSec('7z2 redraw after a read without Nexus', true);
        const afterAway = (await annBtn.textContent()).trim();
        check(awayRead === 1 && awayNote === 1 && afterAway === '19 replies', `${at}: a read without Nexus keeps the count of a thread of 21 with 2 deleted (${awayRead} read, note ${awayNote}, ${afterAway})`);

        // 7ae. Delete raises commentDelSeq before sending DELETE so a concurrent comments read already seeing the lower count does not subtract 1 again
        const aeBatch = Array.from({ length: 20 }, (_, i) => ({ post: post(ME, `0034AE_${i}`), id: `0034AE_${i}`, author: ME, name: 'Me', content: `AE reply ${i}`, at: Date.now() - 20000 + i, replies: 0, mine: true, parent: NEST_P }));
        annReplies = aeBatch;
        await visit(25);
        let releaseAeDel; delGate = new Promise((res) => { releaseAeDel = res; });
        let releaseAeGet; getGate = new Promise((res) => { releaseAeGet = res; });
        const readsPreAE = getsAsked;
        await annRow.locator(`.comment-replies li.comment[data-cpost="${post(ME, '0034AE_0')}"] [data-cdel]`).click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await until(page, () => [...document.querySelectorAll('#icomments [data-cdel]')].some((b) => b.getAttribute('aria-disabled') === 'true' && !document.querySelector('dialog[open]')), '7ae delete in flight');
        topThread = [{ post: NEST_P, id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 24, mine: false, parent: fx.SONG }];
        annReplies = aeBatch.slice(1);
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); });
        await redrawPage();
        for (let k = 0; k < 200 && getsAsked === readsPreAE; k++) await sleep(40);
        check(getsAsked > readsPreAE, `${at}: the comments are read while the DELETE is out (${getsAsked - readsPreAE} read)`);
        releaseAeDel(); delGate = null;
        await page.locator('.toast', { hasText: 'Comment deleted' }).waitFor();
        releaseAeGet(); getGate = null;
        await until(page, () => { const s = document.querySelector('#icomments'); return !!s && s !== window.__oldSec && !!s.querySelector('li.comment'); }, '7ae redrawn');
        const aeCount = (await annBtn.count()) ? (await annBtn.textContent()).trim() : 'no button';
        check(aeCount === '24 replies', `${at}: concurrent GET /comments during DELETE keeps "24 replies" instead of dropping to 23 (${aeCount})`);

        // 7af. Deleting all 20 loaded replies of a 25-reply thread without redraw removes .comment-replies so clicking "5 replies" re-reads the remaining 5
        const afBatch1 = Array.from({ length: 20 }, (_, i) => ({ post: post(ME, `0034AF1_${i}`), id: `0034AF1_${i}`, author: ME, name: 'Me', content: `AF batch1 ${i}`, at: Date.now() - 30000 + i, replies: 0, mine: true, parent: NEST_P }));
        const afBatch2 = Array.from({ length: 5 }, (_, i) => ({ post: post(ME, `0034AF2_${i}`), id: `0034AF2_${i}`, author: ME, name: 'Me', content: `AF batch2 ${i}`, at: Date.now() - 5000 + i, replies: 0, mine: true, parent: NEST_P }));
        annReplies = afBatch1;
        await visit(25);
        for (let i = 0; i < 20; i++) {
          await annRow.locator(`.comment-replies li.comment[data-cpost="${post(ME, `0034AF1_${i}`)}"] [data-cdel]`).click();
          await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
          await annRow.locator(`.comment-replies li.comment[data-cpost="${post(ME, `0034AF1_${i}`)}"]`).waitFor({ state: 'detached' });
        }
        annReplies = afBatch2;
        const afBtnText = (await annBtn.textContent()).trim();
        const afExpanded = await annBtn.getAttribute('aria-expanded');
        const afBoxCount = await annRow.locator(':scope > .comment-sub > .comment-replies').count();
        const afReadsBefore = postGetsAsked;
        await annBtn.click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'AF batch2 0' }).waitFor({ timeout: 5000 }).catch(() => {});
        const afLoadedCount = await annRow.locator('.comment-replies li.comment').count();
        check(afBtnText === '5 replies' && afExpanded === 'false' && afBoxCount === 0 && postGetsAsked === afReadsBefore + 1 && afLoadedCount === 5, `${at}: deleting all 20 loaded replies of 25 removes .comment-replies and clicking "5 replies" reads remaining 5 (${afBtnText}, expanded=${afExpanded}, boxes=${afBoxCount}, reads=${postGetsAsked - afReadsBefore}, loaded=${afLoadedCount})`);

        // 7ag. Thread > 20 with non-comment entries (e.g. 20 comments + 1 non-comment = 21): keep over20 while was >= 20 across delete + reopen at 20 + 2nd delete + lagging redraw
        const agReplies = Array.from({ length: 20 }, (_, i) => ({ post: post(ME, `0034AG_${i}`), id: `0034AG_${i}`, author: ME, name: 'Me', content: `AG reply ${i}`, at: Date.now() - 20000 + i, replies: 0, mine: true, parent: NEST_P }));
        annReplies = agReplies;
        await visit(21);
        await annRow.locator(`.comment-replies li.comment[data-cpost="${post(ME, '0034AG_0')}"] [data-cdel]`).click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await annRow.locator(`.comment-replies li.comment[data-cpost="${post(ME, '0034AG_0')}"]`).waitFor({ state: 'detached' });
        // Redraw while count lags at 21 (sets cached.again because was !== 20), then reopen replies() at was === 20 with 19 comments + 1 non-comment
        annReplies = agReplies.slice(1); count(21);
        await newSec('7ag redraw before reopen at 20', true);
        count(20);
        const agReadsBefore = postGetsAsked;
        await annBtn.click(); await annBtn.click();
        for (let k = 0; k < 100 && postGetsAsked === agReadsBefore; k++) await sleep(40);
        await until(page, () => !document.querySelector('#icomments [data-rloading]'), '7ag reopened at 20');
        // Delete 2nd reply (20 -> 19) while Nexus lags at 20, then whole-page redraw must reconcile 20 -> 19 (needs cached.over20 = true)
        await annRow.locator(`.comment-replies li.comment[data-cpost="${post(ME, '0034AG_1')}"] [data-cdel]`).click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await annRow.locator(`.comment-replies li.comment[data-cpost="${post(ME, '0034AG_1')}"]`).waitFor({ state: 'detached' });
        annReplies = agReplies.slice(1); count(20);
        await newSec('7ag redraw after 2nd delete', true);
        const agCount = (await annBtn.textContent()).trim();
        check(postGetsAsked === agReadsBefore + 1 && agCount === '19 replies', `${at}: >20 thread with non-comment keeps "19 replies" after delete + reopen at 20 + 2nd delete (reads=${postGetsAsked - agReadsBefore}, ${agCount})`);

        // 7aa. Post in thread > 20 replies while a lagging show() is in flight keeps +1 count (26 replies)
        annReplies = Array.from({ length: 20 }, (_, i) => ({ post: post(THEM, `0034AA${i}`), id: `0034AA${i}`, author: THEM, name: 'Ann', content: `Over20 reply ${i}`, at: Date.now() - 20000 + i, replies: 0, mine: false, parent: NEST_P }));
        await visit(25);
        await topBox.fill('Lagging show trigger');
        let releaseLagShow; getGate = new Promise((res) => { releaseLagShow = res; });
        const readsPreAA = getsAsked;
        await topBtn.click();
        await page.locator('.toast', { hasText: 'Comment posted' }).waitFor();
        for (let k = 0; k < 200 && getsAsked === readsPreAA; k++) await sleep(40);
        // Post a reply while the earlier show() (still counting Ann at 25) is in flight, wait for 26 replies, then release lagging show()
        await annRow.locator(':scope > .toolbar [data-creply]').click();
        await annRow.locator(':scope > .comment-sub > form.comment-form textarea').fill('Twenty-sixth reply');
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        await annRow.locator(':scope > .comment-sub > form.comment-form button').click();
        await until(page, () => document.querySelector('#icomments [data-creplies]')?.textContent.trim() === '26 replies', '26 replies shown');
        releaseLagShow(); getGate = null;
        await sec.locator('li.comment', { hasText: 'Lagging show trigger' }).waitFor();
        const aaCount = (await annBtn.textContent()).trim();
        check(aaCount === '26 replies', `${at}: lagging show() after post in >20 thread keeps "26 replies" (${aaCount})`);

        // 7ab. Nested reply posted while parent replies() runs AFTER postSeq already includes it: no double-count
        const AB_R1 = post(ME, '0034ABR1');
        let abReplies = [{ post: post(ME, '0034ABR11'), id: '0034ABR11', author: ME, name: 'Me', content: 'Nested base', at: Date.now() - 10000, replies: 0, mine: true, parent: AB_R1 }];
        topThread = [{ post: NEST_P, id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 1, mine: false, parent: fx.SONG }];
        annReplies = [{ post: AB_R1, id: '0034ABR1', author: ME, name: 'Me', content: 'Parent reply', at: Date.now() - 30000, replies: 1, mine: true, parent: NEST_P }];
        await page.route(/\/v1\/comments\?post=/, async (r) => {
          const u = new URL(r.request().url());
          if (r.request().method() === 'GET' && u.searchParams.get('post') === AB_R1) {
            return r.fulfill({ json: { parent: AB_R1, indexed: true, comments: abReplies } });
          }
          return r.fallback();
        });
        await fx.go(page, '/playlists'); await fx.go(page, '/song/lib-1');
        await annBtn.click();
        const r1AB = annRow.locator('.comment-replies li.comment', { hasText: 'Parent reply' });
        await r1AB.waitFor();
        // Mark Ann stale BEFORE nested POST so reopening Ann after postSeq runs parent replies() with no section show()
        count(2);
        await newSec('7ab Ann stale while open', true);
        count(1);
        await r1AB.locator(':scope > .toolbar [data-creplies]').click();
        await r1AB.locator('.comment-replies li.comment', { hasText: 'Nested base' }).waitFor();
        await r1AB.locator(':scope > .toolbar [data-creply]').click();
        await r1AB.locator(':scope > .comment-sub > form.comment-form textarea').fill('Nested double check');
        let releaseABPost; postGate = new Promise((res) => { releaseABPost = res; });
        await r1AB.locator(':scope > .comment-sub > form.comment-form button').focus();
        await page.keyboard.press('Enter');
        await until(page, () => document.querySelector('#icomments .comment-replies form.comment-form button')?.getAttribute('aria-disabled') === 'true', '7ab nested POST in flight');
        // Now trigger parent (Ann) replies() AFTER postSeq (without running show()), returning AB_R1 already at replies: 2
        annReplies = [{ ...annReplies[0], replies: 2 }];
        abReplies = [...abReplies, { post: post(ME, '0034ABR12'), id: '0034ABR12', author: ME, name: 'Me', content: 'Nested double check', at: Date.now(), replies: 0, mine: true, parent: AB_R1 }];
        await annBtn.click(); // close Ann
        await annBtn.click(); // triggers Ann GET /comments?post= AFTER postSeq (since Ann sub.stale was true)
        await until(page, () => document.querySelector('#icomments .comment-replies li.comment [data-creplies]')?.textContent.trim() === '2 replies', '7ab parent replies() drew 2 replies');
        await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
        releaseABPost(); postGate = null;
        await page.locator('.toast', { hasText: 'Reply posted' }).waitFor();
        await until(page, () => !document.querySelector('#icomments .comment-sub[data-rloading]'), '7ab replies settled');
        const abCount = (await annRow.locator('.comment-replies li.comment', { hasText: 'Parent reply' }).locator(':scope > .toolbar [data-creplies]').textContent()).trim();
        check(abCount === '2 replies', `${at}: nested replies() read after postSeq counting the reply doesn't double-count (${abCount})`);

        // 7ac. gone stays until a real Nexus answer asked after delete (nested thread + indexed: false)
        const AC_R1 = post(ME, '0034ACR1');
        let acReplies = [
          { post: post(ME, '0034ACR11'), id: '0034ACR11', author: ME, name: 'Me', content: 'AC del 1', at: Date.now() - 10000, replies: 0, mine: true, parent: AC_R1 },
          { post: post(ME, '0034ACR12'), id: '0034ACR12', author: ME, name: 'Me', content: 'AC keep 2', at: Date.now() - 5000, replies: 0, mine: true, parent: AC_R1 },
        ];
        const acLagging = acReplies;
        topThread = [{ post: NEST_P, id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 1, mine: false, parent: fx.SONG }];
        annReplies = [{ post: AC_R1, id: '0034ACR1', author: ME, name: 'Me', content: 'AC parent reply', at: Date.now() - 30000, replies: 2, mine: true, parent: NEST_P }];
        await page.route(/\/v1\/comments\?post=/, async (r) => {
          const u = new URL(r.request().url());
          if (r.request().method() === 'GET' && u.searchParams.get('post') === AC_R1) {
            return r.fulfill({ json: { parent: AC_R1, indexed: true, comments: acReplies } });
          }
          return r.fallback();
        });
        await page.route(/\/v1\/comments\?post=.*0034ACR/, async (r) => {
          if (r.request().method() === 'DELETE') {
            const target = new URL(r.request().url()).searchParams.get('post');
            acReplies = acReplies.filter((x) => x.post !== target);
            return r.fulfill({ json: { deleted: 1 } });
          }
          return r.fallback();
        });
        await fx.go(page, '/playlists'); await fx.go(page, '/song/lib-1');
        await annBtn.click();
        const r1AC = annRow.locator('.comment-replies li.comment', { hasText: 'AC parent reply' });
        await r1AC.waitFor();
        await r1AC.locator(':scope > .toolbar [data-creplies]').click();
        await r1AC.locator('.comment-replies li.comment', { hasText: 'AC del 1' }).waitFor();
        await r1AC.locator('.comment-replies li.comment', { hasText: 'AC del 1' }).locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await r1AC.locator('.comment-replies li.comment', { hasText: 'AC del 1' }).waitFor({ state: 'detached' });
        acReplies = acLagging; // Nexus still lags with 2
        // Whole-page redraw (restores nested AC_R1 from Ann's replyCache whose count was locally lowered to 1!)
        await newSec('7ac nested redraw while Nexus lags', true);
        // Now make Ann fetch fresh from Nexus (still saying AC_R1 has replies: 2)
        await annBtn.click(); count(2);
        await newSec('7ac mark Ann stale', false);
        await until(page, () => { const s = document.querySelector('#icomments'); return !!s && s !== window.__oldSec && !!s.querySelector('li.comment'); }, '7ac mark Ann stale');
        count(1);
        await annBtn.click();
        await until(page, () => !document.querySelector('#icomments .comment-sub[data-rloading]'), '7ac Ann fresh read');
        const acCountNested = (await annRow.locator('.comment-replies li.comment', { hasText: 'AC parent reply' }).locator(':scope > .toolbar [data-creplies]').textContent()).trim();
        check(acCountNested === '1 reply', `${at}: nested thread keeps gone across local-cache redraw until parent Nexus read catches up (${acCountNested})`);

        // indexed: false section read does not clear gone for top-level thread
        topThread = [{ post: NEST_P, id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: 2, mine: false, parent: fx.SONG }];
        annReplies = [
          { post: post(ME, '0034AD1'), id: '0034AD1', author: ME, name: 'Me', content: 'AD del 1', at: Date.now() - 10000, replies: 0, mine: true, parent: NEST_P },
          { post: post(ME, '0034AD2'), id: '0034AD2', author: ME, name: 'Me', content: 'AD keep 2', at: Date.now() - 5000, replies: 0, mine: true, parent: NEST_P },
        ];
        const adLagging = annReplies;
        await fx.go(page, '/playlists'); await fx.go(page, '/song/lib-1');
        await annBtn.click(); await annRow.locator('.comment-replies li.comment', { hasText: 'AD del 1' }).waitFor();
        await annRow.locator('.comment-replies li.comment', { hasText: 'AD del 1' }).locator('[data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'AD del 1' }).waitFor({ state: 'detached' });
        annReplies = adLagging;
        // First redraw: indexed: false (Nexus down, local count only 0/1)
        indexedTop = false; count(0);
        await newSec('7ac unindexed redraw', true);
        // Next redraw: indexed: true, Nexus still lags at 2
        indexedTop = true; count(2);
        await newSec('7ac re-indexed lagging redraw', true);
        const adCount = (await annBtn.textContent()).trim();
        check(adCount === '1 reply', `${at}: indexed: false redraw does not clear gone (${adCount})`);

        // 7ad. Whole-page redraw preserves reply textarea cursor selection
        await annRow.locator(':scope > .toolbar [data-creply]').click();
        const adBox = annRow.locator(':scope > .comment-sub > form.comment-form textarea');
        await adBox.fill('Hello world');
        await adBox.focus();
        await adBox.evaluate((t) => t.setSelectionRange(5, 5));
        await newSec('7ad whole-page redraw cursor', true);
        const keptCursor = await page.evaluate(() => {
          const a = document.activeElement;
          return { isTa: !!a && a.matches('.comment-sub form.comment-form textarea'), val: a?.value || '', start: a?.selectionStart, end: a?.selectionEnd };
        });
        check(keptCursor.isTa && keptCursor.val === 'Hello world' && keptCursor.start === 5 && keptCursor.end === 5, `${at}: whole-page redraw keeps reply focus and cursor position (${JSON.stringify(keptCursor)})`);
        await page.evaluate(() => { const a = document.activeElement; if (a && a.matches('textarea')) { a.value = ''; a.dispatchEvent(new Event('input', { bubbles: true })); } });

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

    // 8. Hanging GET /comments?post= aborts after 65 s (the node's own two reads take 60 s at the most), shows timeout toast, clears data-rloading, and unblocks deferred star redraw
    {
      const { page, context, state } = await fx.create(browser, 1280, {
        mobile: false,
        fixtures: { '/tags': { body: { uri: fx.SONG, tags: [] } } },
      });
      try {
        let myRev = null;
        let itemGets = 0;
        await page.clock.install();
        await page.route('**/v1/item/song/lib-1*', async (r) => { itemGets++; return r.fallback(); });
        await page.route('**/v1/reviews*', async (r) => {
          const req = r.request();
          if (req.method() === 'PUT') { myRev = { author: ME, you: true, rating: req.postDataJSON().rating, text: '' }; return r.fulfill({ json: myRev }); }
          return r.fulfill({ json: { reviews: myRev ? [myRev] : [] } });
        });
        await page.route('**/v1/comments*', async (r) => {
          const req = r.request(); const u = new URL(req.url());
          if (req.method() === 'GET' && u.searchParams.get('post')) {
            return new Promise(() => {}); // hang until client aborts at 65 s
          }
          if (req.method() === 'GET') {
            return r.fulfill({ json: { parent: fx.SONG, indexed: true, comments: [{ post: post(THEM, '0034C'), id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now(), replies: 1, mine: false, parent: fx.SONG }] } });
          }
          return r.fallback();
        });
        await fx.go(page, '/song/lib-1');
        await page.locator('#icomments [data-creplies]').waitFor();
        await page.click('#icomments [data-creplies]');
        await page.waitForSelector('#icomments .comment-sub[data-rloading]', { state: 'attached' });
        await page.click('#stars [data-rate="8"]');
        await page.waitForFunction(() => document.querySelector('#ratingval')?.textContent === '4 of 5');
        const itemsBeforeHang = itemGets;
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); });
        await page.clock.fastForward(60000);
        check(await page.evaluate(() => !!document.querySelector('#icomments .comment-sub[data-rloading]') && !document.querySelector('.toast.error.show')), '1280: a read of replies is not cut within the 60 s the node may take for it');
        await page.clock.fastForward(5500);
        await page.locator('.toast.error', { hasText: 'didn’t answer in time' }).waitFor();
        // Allow renderAfterTyping()'s 250 ms timer to fire once data-rloading cleared
        await page.clock.fastForward(400);
        for (let i = 0; i < 50 && itemGets === itemsBeforeHang; i++) await sleep(40);
        await until(page, () => { const s = document.querySelector('#icomments'); return !!s && s !== window.__oldSec && !!s.querySelector('[data-creplies]'); }, 'drawn again after the cut, its comments read afresh');
        const afterAbort = await page.evaluate(() => ({
          rloading: document.querySelectorAll('#icomments .comment-sub[data-rloading]').length,
          expanded: document.querySelector('#icomments [data-creplies]')?.getAttribute('aria-expanded'),
        }));
        check(afterAbort.rloading === 0 && afterAbort.expanded === 'false' && itemGets > itemsBeforeHang, `1280: hanging /comments?post= aborts after 65 s, clears data-rloading, and unblocks deferred star redraw (${JSON.stringify(afterAbort)}, itemGets=${itemGets - itemsBeforeHang})`);
        check(state.errors.length === 0, `1280 timeout: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 9. Hanging GET /comments?uri= (section's own read) aborts after 65 s, clears _loading, and shows Try again
    {
      const { page, context, state } = await fx.create(browser, 1280, {
        mobile: false,
        fixtures: { '/tags': { body: { uri: fx.SONG, tags: [] } } },
      });
      try {
        await page.clock.install();
        await page.route('**/v1/comments*', async (r) => {
          const req = r.request(); const u = new URL(req.url());
          if (req.method() === 'GET' && !u.searchParams.get('post')) {
            return new Promise(() => {}); // hang until client aborts at 65 s
          }
          return r.fallback();
        });
        await fx.go(page, '/song/lib-1');
        await page.waitForSelector('#icomments .skeleton', { state: 'attached' });
        await page.clock.fastForward(60000);
        check(await page.evaluate(() => !!document.querySelector('#icomments .skeleton') && !document.querySelector('#icomments [data-cagain]')), '1280: GET /comments?uri= is not cut within 60 s');
        await page.clock.fastForward(5500);
        const sawAgain = await page.locator('#icomments [data-cagain]').waitFor({ timeout: 5000 }).then(() => true, () => false);
        check(sawAgain && await page.evaluate(() => /didn’t answer in time/.test(document.querySelector('#icomments [data-cunread]')?.textContent || '')), '1280: hanging GET /comments?uri= aborts after 65 s and shows Try again');
        check(state.errors.length === 0, `1280 top comments timeout: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 10. Deleting the last listed reply while a reply read is in flight does not draw an open box when the read answers
    {
      const { page, context, state } = await fx.create(browser, 1280, {
        mobile: false,
        fixtures: { '/tags': { body: { uri: fx.SONG, tags: [] } } },
      });
      try {
        const REPLY_ID = post(ME, '0034R_LAST');
        const ANN_POST = post(THEM, '0034C');
        let parentCount = 1;
        let holdReply = null;
        let delayReply = false;
        const repliesData = [{ post: REPLY_ID, id: '0034R_LAST', author: ME, name: 'Me', content: 'Only reply', at: Date.now() - 10000, replies: 0, mine: true, parent: ANN_POST }];
        await page.route('**/v1/comments*', async (r) => {
          const req = r.request(); const u = new URL(req.url());
          if (req.method() === 'GET') {
            const p = u.searchParams.get('post');
            if (p) {
              if (delayReply) await new Promise((res) => { holdReply = res; });
              return r.fulfill({ json: { parent: p, indexed: true, comments: repliesData } });
            }
            return r.fulfill({ json: { parent: fx.SONG, indexed: true, comments: [{ post: ANN_POST, id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: parentCount, mine: false, parent: fx.SONG }] } });
          }
          if (req.method() === 'DELETE') {
            parentCount = 1;
            return r.fulfill({ json: { deleted: 1 } });
          }
          return r.fallback();
        });
        await fx.go(page, '/song/lib-1');
        const annRow = page.locator('#icomments li.comment', { hasText: 'Ann' });
        const annBtn = annRow.locator(':scope > .toolbar [data-creplies]');
        await annBtn.waitFor();
        // Open indexed thread (no [data-runread]), redraw while open with higher count so collapsing and reopening sets sub.stale without [data-runread]
        await annBtn.click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Only reply' }).waitFor();
        parentCount = 2;
        await page.evaluate(() => { window.__oldSec = document.querySelector('#icomments'); document.querySelector('#ifav').click(); });
        await until(page, () => { const s = document.querySelector('#icomments'); return !!s && s !== window.__oldSec && s.querySelector('[data-creplies]')?.textContent.trim() === '2 replies'; }, '10 redrawn with 2 replies');
        await annBtn.click();
        delayReply = true;
        await annBtn.click();
        await until(page, () => document.querySelector('#icomments .comment-sub[data-rloading]'), '10 reply read in flight');
        // Delete the last listed reply while that read is in flight (parent still counts 1 unlisted reply -> box detaches)
        await annRow.locator('.comment-replies li.comment [data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await annRow.locator('.comment-replies').waitFor({ state: 'detached' });
        check((await annBtn.textContent()).trim() === '1 reply', '1280: deleting the last listed reply detaches .comment-replies');
        // Now the in-flight GET /comments?post= resolves
        holdReply(); holdReply = null;
        await until(page, () => !document.querySelector('#icomments .comment-sub[data-rloading]'), '10 reply read settled');
        await sleep(150);
        const boxCount = await annRow.locator('.comment-replies').count();
        check(boxCount === 0, `1280: late reply read after deleting last listed reply does not draw an open .comment-replies box (boxes=${boxCount})`);
        check(state.errors.length === 0, `1280 deleted-last-reply race: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 10b. Deleting the last listed reply while a retry GET /comments?post= is in flight and fails suppresses error toast and leaves no .comment-replies box
    {
      const { page, context, state } = await fx.create(browser, 1280, {
        mobile: false,
        fixtures: { '/tags': { body: { uri: fx.SONG, tags: [] } } },
      });
      try {
        const REPLY_ID = post(ME, '0034R_FAIL_LAST');
        const ANN_POST = post(THEM, '0034C_FAIL_LAST');
        let parentCount = 1;
        let holdReply = null;
        let seenReply = null;
        const replyInFlight = new Promise((r) => { seenReply = r; });
        let failNextReply = false;
        let repliesData = [{ post: REPLY_ID, id: '0034R_FAIL_LAST', author: ME, name: 'Me', content: 'Only reply', at: Date.now() - 10000, replies: 0, mine: true, parent: ANN_POST }];
        await page.route('**/v1/comments*', async (r) => {
          const req = r.request(); const u = new URL(req.url());
          if (req.method() === 'GET' && u.searchParams.get('post')) {
            if (failNextReply) {
              await new Promise((res) => { holdReply = res; if (seenReply) { seenReply(); seenReply = null; } });
              return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver down' }) });
            }
            return r.fulfill({ json: { parent: ANN_POST, indexed: false, comments: repliesData } });
          }
          if (req.method() === 'GET') {
            return r.fulfill({ json: { parent: fx.SONG, indexed: true, comments: [{ post: ANN_POST, id: '0034C_FAIL_LAST', author: THEM, name: 'Ann', content: 'Parent comment', at: Date.now() - 20000, replies: parentCount, mine: false, parent: fx.SONG }] } });
          }
          if (req.method() === 'DELETE') {
            parentCount = 0;
            repliesData = [];
            return r.fulfill({ json: { ok: true } });
          }
          return r.fallback();
        });
        await fx.go(page, '/song/lib-1');
        const annRow = page.locator(`#icomments li.comment[data-cpost="${ANN_POST}"]`);
        await annRow.locator('[data-creplies]').click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Only reply' }).waitFor();
        await annRow.locator('[data-creplies]').click(); // collapse stale replies box
        failNextReply = true;
        await annRow.locator('[data-creplies]').click(); // reopen stale replies -> starts retry GET /comments?post=
        await Promise.race([replyInFlight, new Promise((_, rej) => setTimeout(() => rej(new Error('10b retry reply read not seen')), 15000))]);
        await until(page, () => !!document.querySelector('#icomments .comment-sub[data-rloading]'), '10b retry reply read in flight');
        await annRow.locator('.comment-replies li.comment [data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await page.locator('.toast', { hasText: 'Comment deleted' }).waitFor();
        await until(page, () => !document.querySelector('#icomments [data-creplies]') && document.querySelectorAll('#icomments .comment-replies li.comment').length === 0, '10b last reply deleted while retry in flight');
        holdReply(); holdReply = null;
        await until(page, () => !document.querySelector('#icomments .comment-sub[data-rloading]'), '10b failed retry settled');
        await sleep(150);
        const boxCount = await annRow.locator('.comment-replies').count();
        const unreadCount = await annRow.locator('[data-runread]').count();
        const errToast = await page.evaluate(() => document.querySelector('.toast.error')?.textContent?.trim() || '');
        check(boxCount === 0 && unreadCount === 0, `1280: failed reply retry after deleting only stale reply leaves no .comment-replies box or unread note (boxes=${boxCount}, unread=${unreadCount})`);
        check(errToast === '', `1280: failed reply retry after deleting only reply shows no error toast (${JSON.stringify(errToast)})`);
        check(state.errors.length === 0, `1280 failed-deleted-only-reply race: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 10d. Deleting the last listed reply on a stale [data-runread] thread while another unlisted reply remains suppresses error toast when an in-flight retry fails
    {
      const { page, context, state } = await fx.create(browser, 1280, {
        mobile: false,
        fixtures: { '/tags': { body: { uri: fx.SONG, tags: [] } } },
      });
      try {
        const REPLY_ID = post(ME, '0034R_STALE_KEEP');
        const ANN_POST = post(THEM, '0034C_STALE_KEEP');
        let parentCount = 2;
        let holdReply = null;
        let seenReply = null;
        const replyInFlight = new Promise((r) => { seenReply = r; });
        let failNextReply = false;
        const listedReply = { post: REPLY_ID, id: '0034R_STALE_KEEP', author: ME, name: 'Me', content: 'Only stale listed reply', at: Date.now() - 10000, replies: 0, mine: true, parent: ANN_POST };
        await page.route('**/v1/comments*', async (r) => {
          const req = r.request(); const u = new URL(req.url());
          if (req.method() === 'GET' && u.searchParams.get('post')) {
            if (failNextReply) {
              await new Promise((res) => { holdReply = res; if (seenReply) { seenReply(); seenReply = null; } });
              return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver down' }) });
            }
            return r.fulfill({ json: { parent: ANN_POST, indexed: false, comments: [listedReply] } });
          }
          if (req.method() === 'GET') {
            return r.fulfill({ json: { parent: fx.SONG, indexed: true, comments: [{ post: ANN_POST, id: '0034C_STALE_KEEP', author: THEM, name: 'Ann', content: 'Parent comment', at: Date.now() - 20000, replies: parentCount, mine: false, parent: fx.SONG }] } });
          }
          if (req.method() === 'DELETE') {
            parentCount = 1;
            return r.fulfill({ json: { deleted: 1 } });
          }
          return r.fallback();
        });
        await fx.go(page, '/song/lib-1');
        const annRow = page.locator(`#icomments li.comment[data-cpost="${ANN_POST}"]`);
        await annRow.locator('[data-creplies]').click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Only stale listed reply' }).waitFor();
        await annRow.locator('[data-creplies]').click(); // collapse stale replies box
        failNextReply = true;
        await annRow.locator('[data-creplies]').click(); // reopen stale replies -> starts retry GET /comments?post=
        await Promise.race([replyInFlight, new Promise((_, rej) => setTimeout(() => rej(new Error('10d retry reply read not seen')), 15000))]);
        await until(page, () => !!document.querySelector('#icomments .comment-sub[data-rloading]'), '10d retry reply read in flight');
        await annRow.locator('.comment-replies li.comment [data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await page.locator('.toast', { hasText: 'Comment deleted' }).waitFor();
        await until(page, () => document.querySelectorAll('#icomments .comment-replies li.comment').length === 0, '10d last listed reply deleted while retry in flight');
        holdReply(); holdReply = null;
        await until(page, () => !document.querySelector('#icomments .comment-sub[data-rloading]'), '10d failed retry settled');
        await sleep(150);
        const boxCount = await annRow.locator('.comment-replies').count();
        const expanded = await annRow.locator('[data-creplies]').getAttribute('aria-expanded');
        const errToast = await page.evaluate(() => document.querySelector('.toast.error')?.textContent?.trim() || '');
        check(boxCount === 0 && expanded === 'false', `1280: failed retry on stale thread after deleting last listed reply detaches .comment-replies and resets aria-expanded (boxes=${boxCount}, expanded=${expanded})`);
        check(errToast === '', `1280: failed retry on stale thread after deleting last listed reply shows no error toast (${JSON.stringify(errToast)})`);
        check(state.errors.length === 0, `1280 stale-deleted-last-listed race: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 10c. Deleting the last listed reply (with another still counted on the server) detaches .comment-replies; a failing in-flight reply read keeps 0 boxes and no error toast
    {
      const { page, context, state } = await fx.create(browser, 1280, {
        mobile: false,
        fixtures: { '/tags': { body: { uri: fx.SONG, tags: [] } } },
      });
      try {
        const REPLY_ID = post(ME, '0034R_EXISTING_LISTED');
        const REPLY_POSTED = post(ME, '0034R_FAIL_LISTED');
        const ANN_POST = post(THEM, '0034C_FAIL_LISTED');
        let parentCount = 2;
        let holdReply = null;
        let seenReply = null;
        const replyInFlight = new Promise((r) => { seenReply = r; });
        let delayNextReply = false;
        const existingReply = { post: REPLY_ID, id: '0034R_EXISTING_LISTED', author: ME, name: 'Me', content: 'Listed reply', at: Date.now() - 10000, replies: 0, mine: true, parent: ANN_POST };
        await page.route('**/v1/comments*', async (r) => {
          const req = r.request(); const u = new URL(req.url());
          if (req.method() === 'GET' && u.searchParams.get('post')) {
            if (delayNextReply) {
              await new Promise((res) => { holdReply = res; if (seenReply) { seenReply(); seenReply = null; } });
              return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'homeserver down' }) });
            }
            return r.fulfill({ json: { parent: ANN_POST, indexed: true, comments: [existingReply] } });
          }
          if (req.method() === 'GET') {
            return r.fulfill({ json: { parent: fx.SONG, indexed: true, comments: [{ post: ANN_POST, id: '0034C_FAIL_LISTED', author: THEM, name: 'Ann', content: 'Parent comment', at: Date.now() - 20000, replies: parentCount, mine: false, parent: fx.SONG }] } });
          }
          if (req.method() === 'POST') {
            parentCount = 3;
            const b = req.postDataJSON();
            return r.fulfill({ json: { post: REPLY_POSTED, id: '0034R_FAIL_LISTED', author: ME, name: 'Me', content: b.content, at: Date.now(), replies: 0, mine: true, parent: b.reply_to } });
          }
          if (req.method() === 'DELETE') {
            parentCount = 2;
            return r.fulfill({ json: { deleted: 1 } });
          }
          return r.fallback();
        });
        await fx.go(page, '/song/lib-1');
        const annRow = page.locator(`#icomments li.comment[data-cpost="${ANN_POST}"]`);
        await annRow.locator('[data-creplies]').click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Listed reply' }).waitFor();
        delayNextReply = true;
        await annRow.locator(':scope > .toolbar [data-creply]').click();
        await annRow.locator(':scope > .comment-sub textarea').fill('Second reply');
        await annRow.locator(':scope > .comment-sub > form.comment-form button').click();
        await page.locator('.toast', { hasText: 'Reply posted' }).waitFor();
        await Promise.race([replyInFlight, new Promise((_, rej) => setTimeout(() => rej(new Error('10c post-reply read not seen')), 15000))]);
        await until(page, () => !!document.querySelector('#icomments .comment-sub[data-rloading]'), '10c post-reply read in flight');
        await annRow.locator('.comment-replies li.comment [data-cdel]').click();
        await page.locator('dialog[open] .choice', { hasText: 'Delete' }).click();
        await page.locator('.toast', { hasText: 'Comment deleted' }).waitFor();
        await until(page, () => document.querySelectorAll('#icomments .comment-replies').length === 0, '10c last listed reply deleted while post-reply read in flight');
        holdReply(); holdReply = null;
        await until(page, () => !document.querySelector('#icomments .comment-sub[data-rloading]'), '10c failed reply read settled');
        await sleep(150);
        const boxCount = await annRow.locator('.comment-replies').count();
        const errToast = await page.evaluate(() => document.querySelector('.toast.error')?.textContent?.trim() || '');
        check(boxCount === 0, `1280: failed reply read after deleting last listed reply detaches .comment-replies (boxes=${boxCount})`);
        check(errToast === '', `1280: failed reply read after deleting last listed reply shows no error toast (${JSON.stringify(errToast)})`);
        check(state.errors.length === 0, `1280 failed-deleted-last-listed race: no page errors (${state.errors.join('; ')})`);
      } finally {
        await context.close();
      }
    }

    // 11. Posting a reply to an already-loaded thread and collapsing it before GET /comments?post= settles still updates the hidden box for reopen
    {
      const { page, context, state } = await fx.create(browser, 1280, {
        mobile: false,
        fixtures: { '/tags': { body: { uri: fx.SONG, tags: [] } } },
      });
      try {
        const ANN_POST = post(THEM, '0034C');
        const repliesData = [{ post: post(ME, '0034R1'), id: '0034R1', author: ME, name: 'Me', content: 'Initial reply', at: Date.now() - 10000, replies: 0, mine: true, parent: ANN_POST }];
        let delayReply = false;
        let holdReply = null;
        await page.route('**/v1/comments*', async (r) => {
          const req = r.request(); const u = new URL(req.url());
          if (req.method() === 'GET') {
            const p = u.searchParams.get('post');
            if (p) {
              if (delayReply) await new Promise((res) => { holdReply = res; });
              return r.fulfill({ json: { parent: p, indexed: true, comments: repliesData } });
            }
            return r.fulfill({ json: { parent: fx.SONG, indexed: true, comments: [{ post: ANN_POST, id: '0034C', author: THEM, name: 'Ann', content: 'First comment', at: Date.now() - 60000, replies: repliesData.length, mine: false, parent: fx.SONG }] } });
          }
          if (req.method() === 'POST') {
            const b = req.postDataJSON();
            const c = { post: post(ME, '0034R2'), id: '0034R2', author: ME, name: 'Me', content: b.content, at: Date.now(), replies: 0, mine: true, parent: b.reply_to };
            repliesData.push(c);
            return r.fulfill({ json: c });
          }
          return r.fallback();
        });
        await fx.go(page, '/song/lib-1');
        const annRow = page.locator('#icomments li.comment', { hasText: 'Ann' });
        const annBtn = annRow.locator(':scope > .toolbar [data-creplies]');
        await annBtn.click();
        await annRow.locator('.comment-replies li.comment', { hasText: 'Initial reply' }).waitFor();
        await annRow.locator(':scope > .toolbar [data-creply]').click();
        await annRow.locator(':scope > .comment-sub > form.comment-form textarea').fill('Posted then collapsed');
        delayReply = true;
        await annRow.locator(':scope > .comment-sub > form.comment-form button').click();
        await until(page, () => document.querySelector('#icomments .comment-sub[data-rloading]'), '11 post reply read in flight');
        // Collapse thread while GET /comments?post= is in flight
        await annBtn.click();
        check(await annRow.locator('.comment-replies').evaluate((el) => el.hidden), '1280: thread collapsed while reply read is in flight');
        holdReply(); holdReply = null;
        await until(page, () => !document.querySelector('#icomments .comment-sub[data-rloading]'), '11 post reply read settled');
        // Reopen thread: newly posted reply must be visible inside the box
        await annBtn.click();
        const visibleNew = await annRow.locator('.comment-replies li.comment', { hasText: 'Posted then collapsed' }).isVisible();
        check(visibleNew, '1280: reopening thread collapsed during post-reply read shows the new reply');
        check(state.errors.length === 0, `1280 collapsed-during-reply-read: no page errors (${state.errors.join('; ')})`);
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
