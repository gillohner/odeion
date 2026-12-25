// Comments on an item page say that a comment is public in the box itself: the box reads "Add a
// public comment" (its placeholder and its name), and the line that ended every thread, "A comment
// is a public post on your homeserver, so every Pubky app shows it.", is no longer drawn: it is
// the comment and reply boxes' description, read out by a screen reader. Song page, with no comments
// and with one (its Reply box too), at 1280, 412 and 360 (phone).
//   node tools/ui-comments-public.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'comments-public-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const ME = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const SENTENCE = 'A comment is a public post on your homeserver, so every Pubky app shows it.';
const one = { post: `pubky://${ME}/pub/social/v1/posts/0034A`, id: '0034A', author: ME, content: 'Lovely bass line', at: Date.now() - 60000, replies: 0, mine: true, parent: fx.SONG };
const base = { '/reviews': { body: { reviews: [] } }, '/tags': { body: { tags: [], uri: fx.SONG } } };
// (a box's description as a screen reader gets it: from Chromium's accessibility tree, by CDP, so a
// description the browser doesn't take, e.g. from an element it leaves out, doesn't count)
const described = async (page, loc) => {
  const cdp = await page.context().newCDPSession(page);
  try {
    await loc.evaluate((e) => { e.dataset.axProbe = '1'; });
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.querySelector("[data-ax-probe]")' });
    const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { objectId: result.objectId, fetchRelatives: false });
    const n = nodes.find((x) => !x.ignored) || nodes[0];
    return n && n.description ? String(n.description.value).trim() : '';
  } finally { await loc.evaluate((e) => { delete e.dataset.axProbe; }); await cdp.detach(); }
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [width, mobile] of [[1280, false], [412, true], [360, true]]) {
      for (const [name, comments] of [['empty', []], ['one', [one]]]) {
        const at = `${width} ${name}`;
        const { page, context, state } = await fx.create(browser, width, { mobile, fixtures: { ...base, '/comments': { body: { parent: fx.SONG, comments, indexed: true } } } });
        try {
          await fx.go(page, '/song/lib-1');
          const sec = page.locator('#icomments');
          const box = sec.locator('.comments-body > form.comment-form textarea');
          const drawn = await box.waitFor({ timeout: 8000 }).then(() => true, () => false);
          check(drawn, `${at}: the comment box is drawn`);
          if (!drawn) continue;
          if (comments.length) await sec.locator('li.comment').first().waitFor();
          const ph = await box.getAttribute('placeholder'); const label = await box.getAttribute('aria-label');
          check(ph === 'Add a public comment', `${at}: the box says "Add a public comment" (${ph})`);
          check(label === ph, `${at}: its name is what it shows (${label})`);
          const text = (await sec.innerText()).replace(/\s+/g, ' ');
          check(!text.includes('A comment is a public post'), `${at}: the explanation line is not drawn (${text})`);
          check(text.includes(comments.length ? 'Lovely bass line' : 'No comments yet.'), `${at}: the thread still shows (${text})`);
          const desc = await described(page, box);
          check(desc === SENTENCE, `${at}: the box's description says it (${desc})`);
          if (comments.length) {
            await sec.locator('li.comment [data-creply]').first().click();
            const reply = sec.locator('li.comment form.comment-form textarea');
            await reply.waitFor();
            const rd = await described(page, reply);
            check(rd === SENTENCE, `${at}: the Reply box has the same description (${rd})`);
            check((await reply.getAttribute('aria-label')) === 'Reply', `${at}: the Reply box is still named Reply`);
          }
          const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          check(o <= 0, `${at}: nothing wider than the screen (${o})`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
          await sec.scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(SHOTS, `${name}-${width}.png`) });
        } finally { await context.close(); }
      }
      // A thread of 20 replies or more goes up after your own reply (API lists 20 at most)
      {
        const at = `${width} long-thread`;
        const longReplies = Array.from({ length: 20 }, (_, i) => ({ post: `pubky://${ME}/pub/social/v1/posts/r${i}`, id: `r${i}`, author: ME, content: `Reply ${i}`, at: Date.now() - 1000, replies: 0, mine: true, parent: one.post }));
        const { page, context, state } = await fx.create(browser, width, { mobile, fixtures: base });
        await page.route(/\/v1\/comments(\?.*)?$/, (r) => {
          const req = r.request(); const u = new URL(req.url());
          if (req.method() === 'GET' && u.searchParams.get('post')) return r.fulfill({ json: { parent: one.post, comments: longReplies, indexed: true } });
          if (req.method() === 'GET') return r.fulfill({ json: { parent: fx.SONG, comments: [{ ...one, replies: 20 }], indexed: true } });
          if (req.method() === 'POST') return r.fulfill({ json: { post: `pubky://${ME}/pub/social/v1/posts/rnew`, id: 'rnew', author: ME, content: 'Reply 21', at: Date.now(), replies: 0, mine: true } });
          return r.fallback();
        });
        try {
          await fx.go(page, '/song/lib-1');
          const sec = page.locator('#icomments');
          await sec.locator('[data-creplies]').first().waitFor();
          await sec.locator('[data-creply]').first().click();
          await sec.locator('.comment-sub textarea').fill('Reply 21');
          await sec.locator('.comment-sub button').click();
          await page.locator('.toast', { hasText: 'Reply posted' }).waitFor();
          const label = await sec.locator('[data-creplies]').first().textContent();
          check(label.trim() === '21 replies', `${at}: 20-reply thread increments count after posting a reply ("${label.trim()}")`);
          await sec.locator('.comment-replies li.comment').nth(19).waitFor(); // (read again after the post: the node lists 20 at most)
          const after = await sec.locator('[data-creplies]').first().textContent();
          check(after.trim() === '21 replies', `${at}: and it stays once the replies are listed ("${after.trim()}")`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
      // 19 replies with a non-comment, overtaken read + failed re-read, and typing two levels down across show()
      if (width === 360 || width === 1280) {
        {
          const at = `${width} nineteen-mixed`;
          const replies18 = Array.from({ length: 18 }, (_, i) => ({ post: `pubky://${ME}/pub/social/v1/posts/m${i}`, id: `m${i}`, author: ME, content: `Reply ${i}`, at: Date.now() - 1000, replies: 0, mine: true, parent: one.post }));
          let posted = false;
          const { page, context, state } = await fx.create(browser, width, { mobile, fixtures: base });
          await page.route(/\/v1\/comments(\?.*)?$/, (r) => {
            const req = r.request(); const u = new URL(req.url());
            if (req.method() === 'GET' && u.searchParams.get('post')) {
              const list = posted ? [...replies18, { post: `pubky://${ME}/pub/social/v1/posts/m18`, id: 'm18', author: ME, content: 'Reply 19', at: Date.now(), replies: 0, mine: true, parent: one.post }] : replies18;
              return r.fulfill({ json: { parent: one.post, comments: list, indexed: true } });
            }
            if (req.method() === 'GET') return r.fulfill({ json: { parent: fx.SONG, comments: [{ ...one, replies: 19 }], indexed: true } });
            if (req.method() === 'POST') { posted = true; return r.fulfill({ json: { post: `pubky://${ME}/pub/social/v1/posts/m18`, id: 'm18', author: ME, content: 'Reply 19', at: Date.now(), replies: 0, mine: true } }); }
            return r.fallback();
          });
          try {
            await fx.go(page, '/song/lib-1');
            const sec = page.locator('#icomments');
            await sec.locator('[data-creply]').first().click();
            await sec.locator('.comment-sub textarea').fill('Reply 19');
            await sec.locator('.comment-sub button').click();
            await sec.locator('.comment-replies li.comment').nth(18).waitFor();
            const got = (await sec.locator('[data-creplies]').first().textContent()).trim();
            check(got === '19 replies', `${at}: 19 replies with a non-comment lists 19 comments without inflating to 20 ("${got}")`);
            check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
          } finally { await context.close(); }
        }
        {
          const at = `${width} overtaken-reply`;
          const r0 = { post: `pubky://${ME}/pub/social/v1/posts/r0`, id: 'r0', author: ME, content: 'First reply', at: Date.now() - 2000, replies: 0, mine: true, parent: one.post };
          const rNew = { post: `pubky://${ME}/pub/social/v1/posts/r1`, id: 'r1', author: ME, content: 'Second reply', at: Date.now(), replies: 0, mine: true, parent: one.post };
          let releasePost; const postGate = new Promise((res) => { releasePost = res; });
          let postAsked = false; let postReads = 0;
          const { page, context, state } = await fx.create(browser, width, { mobile, fixtures: base });
          await page.route(/\/v1\/comments(\?.*)?$/, async (r) => {
            const req = r.request(); const u = new URL(req.url());
            if (req.method() === 'GET' && u.searchParams.get('post')) {
              postReads++;
              if (postReads === 1) return r.fulfill({ json: { parent: one.post, comments: [r0], indexed: false } });
              if (postReads === 2) return r.fulfill({ json: { parent: one.post, comments: [r0, rNew], indexed: true } });
              return r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Nexus unavailable' }) });
            }
            if (req.method() === 'GET') return r.fulfill({ json: { parent: fx.SONG, comments: [{ ...one, replies: 1 }], indexed: true } });
            if (req.method() === 'POST') { postAsked = true; await postGate; return r.fulfill({ json: rNew }); }
            return r.fallback();
          });
          try {
            await fx.go(page, '/song/lib-1');
            const sec = page.locator('#icomments');
            await sec.locator('[data-creplies]').first().click();
            await sec.locator('.comment-replies li.comment').first().waitFor();
            await sec.locator('[data-creply]').first().click();
            await sec.locator('.comment-sub > form.comment-form textarea').fill('Second reply');
            await sec.locator('.comment-sub > form.comment-form button').click();
            for (let i = 0; i < 200 && !postAsked; i++) await page.waitForTimeout(25);
            // Overtake POST with a replies read that already lists r1, then release POST and let the follow-up read fail
            await sec.locator('[data-creplies]').first().click();
            await sec.locator('[data-creplies]').first().click();
            await sec.locator('.comment-replies li.comment').nth(1).waitFor();
            releasePost();
            await page.locator('.toast', { hasText: 'Nexus unavailable' }).waitFor();
            const got = (await sec.locator('[data-creplies]').first().textContent()).trim();
            check(got === '2 replies', `${at}: overtaken reply + failed re-read keeps 2 replies ("${got}")`);
            check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
          } finally { await context.close(); }
        }
        {
          // A thread longer than a read lists (20): the reply counts once, also when a read lists it before the post is answered
          const at = `${width} long-thread`;
          const reply = (i) => ({ post: `pubky://${ME}/pub/social/v1/posts/l${i}`, id: `l${i}`, author: ME, content: `Reply ${i}`, at: Date.now() - 1000, replies: 0, mine: true, parent: one.post });
          let releasePost; const postGate = new Promise((res) => { releasePost = res; });
          let asked = false;
          const { page, context, state } = await fx.create(browser, width, { mobile, fixtures: base });
          await page.route(/\/v1\/comments(\?.*)?$/, async (r) => {
            const req = r.request(); const u = new URL(req.url());
            if (req.method() === 'GET' && u.searchParams.get('post')) return r.fulfill({ json: { parent: one.post, comments: Array.from({ length: 20 }, (_, i) => reply(asked ? i + 1 : i)), indexed: true } });
            if (req.method() === 'GET') return r.fulfill({ json: { parent: fx.SONG, comments: [{ ...one, replies: 25 }], indexed: true } });
            if (req.method() === 'POST') { asked = true; await postGate; return r.fulfill({ json: reply(20) }); }
            return r.fallback();
          });
          try {
            await fx.go(page, '/song/lib-1');
            const sec = page.locator('#icomments');
            await sec.locator('[data-creply]').first().click();
            await sec.locator('.comment-sub > form.comment-form textarea').fill('Reply 20');
            await sec.locator('.comment-sub > form.comment-form button').click();
            for (let i = 0; i < 200 && !asked; i++) await page.waitForTimeout(25);
            await sec.locator('[data-creplies]').first().click();
            await sec.locator('.comment-replies li.comment', { hasText: 'Reply 20' }).waitFor();
            const said = (await sec.locator('[data-creplies]').first().textContent()).trim();
            releasePost();
            await page.locator('.toast', { hasText: 'Reply posted' }).waitFor();
            const got = await page.waitForFunction(() => { const t = document.querySelector('#icomments [data-creplies]').textContent.trim(); return t === '26 replies' && t; }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => page.locator('#icomments [data-creplies]').first().textContent());
            check(said === '25 replies' && got === '26 replies', `${at}: 25 replies and a new one are 26 (${said} -> ${got})`);
            check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
          } finally { await context.close(); }
        }
        {
          const at = `${width} nested-reply-draw`;
          const r0 = { post: `pubky://${ME}/pub/social/v1/posts/r0`, id: 'r0', author: ME, content: 'First reply', at: Date.now() - 2000, replies: 0, mine: true, parent: one.post };
          const r1 = { post: `pubky://${ME}/pub/social/v1/posts/r1`, id: 'r1', author: ME, content: 'Other reply', at: Date.now() - 1000, replies: 0, mine: false, parent: one.post };
          const topNew = { post: `pubky://${ME}/pub/social/v1/posts/top1`, id: 'top1', author: ME, content: 'Top comment', at: Date.now(), replies: 0, mine: true, parent: fx.SONG };
          let getUriCount = 0; let getPostCount = 0; let dropR0 = false;
          let releaseShow; const showGate = new Promise((res) => { releaseShow = res; });
          let showWaiting = false;
          const { page, context, state } = await fx.create(browser, width, { mobile, fixtures: base });
          await page.route(/\/v1\/comments(\?.*)?$/, async (r) => {
            const req = r.request(); const u = new URL(req.url());
            if (req.method() === 'GET' && u.searchParams.get('post')) {
              getPostCount++;
              return r.fulfill({ json: { parent: one.post, comments: dropR0 ? [r1] : [r0, r1], indexed: true } });
            }
            if (req.method() === 'GET') {
              getUriCount++;
              if (getUriCount === 1) return r.fulfill({ json: { parent: fx.SONG, comments: [{ ...one, replies: 2 }], indexed: true } });
              showWaiting = true;
              await showGate;
              return r.fulfill({ json: { parent: fx.SONG, comments: [topNew, { ...one, replies: 2 }], indexed: true } });
            }
            if (req.method() === 'POST') return r.fulfill({ json: topNew });
            return r.fallback();
          });
          try {
            await fx.go(page, '/song/lib-1');
            const sec = page.locator('#icomments');
            await sec.locator('[data-creplies]').first().click();
            await sec.locator('.comment-replies li.comment').first().waitFor();
            const postReadsBefore = getPostCount;
            await sec.locator('.comments-body > form.comment-form textarea').fill('Top comment');
            await sec.locator('.comments-body > form.comment-form button').click();
            for (let i = 0; i < 200 && !showWaiting; i++) await page.waitForTimeout(25);
            // Type a reply two levels down while show() is in flight
            const child = sec.locator('.comment-replies li.comment').first();
            await child.locator(':scope > .toolbar [data-creply]').click();
            const nestedTa = child.locator(':scope > .comment-sub > form.comment-form textarea');
            await nestedTa.focus();
            await nestedTa.fill('Nested draft');
            releaseShow();
            await sec.locator('li.comment', { hasText: 'Top comment' }).waitFor();
            const afterRedraw = await page.evaluate((p) => {
              const a = document.activeElement;
              const open = document.querySelector(`[data-creplies="${p}"]`)?.getAttribute('aria-expanded');
              return {
                open,
                stillInNested: !!a && a.matches('.comment-replies form.comment-form textarea') && a.value === 'Nested draft',
              };
            }, one.post);
            check(afterRedraw.open === 'true' && getPostCount === postReadsBefore, `${at}: outer redraw keeps open replies from cache without extra /comments?post read (${JSON.stringify(afterRedraw)}, reads=${getPostCount - postReadsBefore})`);
            check(afterRedraw.stillInNested, `${at}: nested draft and focus survive outer redraw`);
            // Regression guard (pre-existing typing.chain fallback): replies refresh dropping the active nested reply moves focus to parent replies button
            dropR0 = true;
            let releaseReplies; const repliesGate = new Promise((res) => { releaseReplies = res; });
            let holdReplies = false;
            await page.route(/\/v1\/comments(\?.*)?$/, async (r) => {
              const req = r.request(); const u = new URL(req.url());
              if (req.method() === 'GET' && u.searchParams.get('post') && holdReplies) {
                await repliesGate;
                return r.fulfill({ json: { parent: one.post, comments: [r1, { post: `pubky://${ME}/pub/social/v1/posts/r2`, id: 'r2', author: ME, content: 'Posted while nested', at: Date.now(), replies: 0, mine: true, parent: one.post }], indexed: true } });
              }
              return r.fallback();
            });
            await sec.locator(`li.comment[data-cpost="${one.post}"] > .toolbar [data-creply]`).click();
            const rForm = sec.locator(`li.comment[data-cpost="${one.post}"] > .comment-sub > form.comment-form`);
            await rForm.locator('textarea').fill('Posted while nested');
            holdReplies = true;
            await rForm.locator('button').click();
            await sec.locator('.comment-replies li.comment').first().locator(':scope > .comment-sub > form.comment-form textarea').focus();
            releaseReplies();
            await sec.locator('.comment-replies li.comment', { hasText: 'Posted while nested' }).waitFor();
            const chainOk = await page.evaluate((p) => document.activeElement?.matches(`[data-creplies="${p}"]`), one.post);
            check(chainOk, `${at}: replies refresh dropping active nested reply moves focus to parent replies button`);
            check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
          } finally { await context.close(); }
        }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'comments-public: ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
