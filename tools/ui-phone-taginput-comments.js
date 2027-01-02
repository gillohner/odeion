// Phone & touch hero tag input ("Add a tag…") and item comments Reply controls:
//   * On phone (`320`, `360`, `412`, `360` Android stub, `800` Layout > Phone) and coarse-pointer
//     screens (`1280` touch), `.taginput` is at least 44 px tall.
//   * Under Android text zoom (`170%` at `360`, `200%` at `320` and `360`), `.taginput` scales with
//     `16ch` so `"Add a tag…"` fits cleanly with room for its datalist button, with no horizontal overflow.
//   * On comments (`mountComments`), `[data-creply]` exposes `aria-expanded`, toggles its reply
//     form closed on a second press (what was typed is there again with the next Reply), closes on `Escape` returning focus to
//     `[data-creply]`, and preserves an open reply form and typed draft when `N replies` loads.
// Real candidate assets, isolated responses: node tools/ui-phone-taginput-comments.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-taginput-comments-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let passed = 0;
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const ME = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const OTHER = 'zswn37ir9t8ge4r4posn4r7ow3eh384c8ud4kkxm585igt38x31o';
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const COARSE_ARGS = ['--blink-settings=textSizeAdjustEnabled=true,primaryPointerType=4,availablePointerTypes=4,primaryHoverType=1,availableHoverTypes=1', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });

const baseFixtures = (sentTags, sentPosts) => ({
  '/me': { body: { role: 'owner', key: ME, zones: null } },
  '/pubky': { body: { user: ME } },
  '/node/settings': { body: { contact: 'me@example.com', discovery: true, token_replaceable: true } },
  '/reviews': { body: { reviews: [] } },
  '/tags': { body: { uri: fx.SONG, tags: [{ label: 'ambient', synced: true }, ...sentTags.map((l) => ({ label: l, synced: false }))] } },
  '/home/tags': { body: { tags: [['ambient', 2]], faces: { ambient: [ME, OTHER] } } },
  '/comments': { body: {
    parent: fx.SONG, indexed: true,
    comments: [
      { post: `pubky://${OTHER}/pub/social/v1/posts/001`, id: '001', author: OTHER, name: 'Klara Sound', content: 'Great track', at: Date.now() - 120000, replies: 1, mine: false, parent: fx.SONG },
      ...sentPosts,
    ],
  } },
  '/comments/replies': { body: {
    parent: `pubky://${OTHER}/pub/social/v1/posts/001`, indexed: true,
    comments: [
      { post: `pubky://${ME}/pub/social/v1/posts/002`, id: '002', author: ME, name: 'Owner', content: 'Existing reply', at: Date.now() - 60000, replies: 0, mine: true, parent: `pubky://${OTHER}/pub/social/v1/posts/001` },
    ],
  } },
});

async function openSong(browser, width, { mobile = false, android = false, layout = null, zoom = 1 } = {}) {
  const sentTags = [];
  const sentPosts = [];
  const fixtures = baseFixtures(sentTags, sentPosts);
  const { context, page, state } = await fx.create(browser, width, { mobile, touch: mobile, tracks: [fx.track], fixtures });
  if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
  if (layout) await context.addInitScript((l) => { localStorage.setItem('pm.layout', l); }, layout);
  await context.route('**/v1/tags?*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(baseFixtures(sentTags, sentPosts)['/tags'].body) }));
  await context.route('**/v1/tags', async (r) => {
    if (r.request().method() === 'PUT') {
      const b = r.request().postDataJSON();
      if (b && b.label) sentTags.push(b.label);
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ label: b?.label }) });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tags: [] }) });
  });
  await context.route('**/v1/discover/uri?*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fixtures['/home/tags'].body) }));
  await context.route('**/v1/reviews?*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ reviews: [] }) }));
  await context.route('**/v1/comments?*', (r) => {
    const u = new URL(r.request().url());
    const post = u.searchParams.get('post');
    const cur = baseFixtures(sentTags, sentPosts);
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(post ? cur['/comments/replies'].body : cur['/comments'].body) });
  });
  await context.route('**/v1/comments', async (r) => {
    if (r.request().method() === 'POST') {
      const b = r.request().postDataJSON();
      const c = { post: `pubky://${ME}/pub/social/v1/posts/new`, id: 'new', author: ME, name: 'Owner', content: b.content, at: Date.now(), replies: 0, mine: true, parent: b.uri || b.reply_to };
      if (b.uri) sentPosts.push(c);
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(c) });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fixtures['/comments'].body) });
  });

  await fx.go(page, '/song/lib-1');
  if (zoom > 1) await textZoom(page, zoom);
  await page.locator('[data-htag-plus]').waitFor();
  await page.locator('#icomments li.comment').first().waitFor();
  return { context, page, state, sentTags };
}

(async () => {
  const bZoom = await chromium.launch({ args: ZOOM_ARGS });
  try {
    for (const cfg of [
      { label: '320', width: 320, mobile: true },
      { label: '320 z200', width: 320, mobile: true, zoom: 2 },
      { label: '360', width: 360, mobile: true },
      { label: '360 Android', width: 360, mobile: true, android: true },
      { label: '360 z170', width: 360, mobile: true, zoom: 1.7 },
      { label: '412', width: 412, mobile: true },
      { label: '800 Layout > Phone', width: 800, layout: 'phone' },
    ]) {
      const { context, page, state, sentTags } = await openSong(bZoom, cfg.width, cfg);
      await page.locator('[data-htag-plus]').click();
      const inp = page.locator('input.taginput[data-htag-add]');
      await inp.waitFor();
      const m = await page.evaluate(() => {
        const i = document.querySelector('input.taginput[data-htag-add]');
        const r = i.getBoundingClientRect();
        const cs = getComputedStyle(i);
        const c = document.createElement('canvas').getContext('2d');
        c.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        const textW = c.measureText(i.placeholder || '').width;
        // Datalist indicator + horizontal padding + borders need ~22 px extra beyond placeholder text
        const room = i.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 20;
        const mEl = document.querySelector('#main');
        return {
          h: r.height,
          w: r.width,
          textW,
          room,
          overflow: Math.max(document.documentElement.scrollWidth - innerWidth, mEl.scrollWidth - mEl.clientWidth),
        };
      });
      check(m.h >= 44, `${cfg.label}: taginput height >= 44 px (${m.h.toFixed(1)} px)`);
      check(m.room >= m.textW, `${cfg.label}: "${'Add a tag…'}" fits with datalist room (${m.room.toFixed(1)} >= ${m.textW.toFixed(1)})`);
      check(m.overflow <= 0, `${cfg.label}: no horizontal overflow (${m.overflow})`);
      if (cfg.label === '320 z200' || cfg.label === '360') {
        await page.screenshot({ path: path.join(SHOTS, `taginput-${cfg.label.replace(/\s+/g, '-')}.png`) });
      }

      // Close taginput via Escape (returns focus to +), then test comment Reply toggle & Escape
      await inp.press('Escape');
      check((await inp.count()) === 0, `${cfg.label}: Escape closes taginput`);
      check(await page.evaluate(() => document.activeElement?.matches('[data-htag-plus]')), `${cfg.label}: Escape on taginput focuses +`);

      const comment = page.locator('#icomments li.comment').first();
      const replyBtn = comment.locator(':scope > .toolbar [data-creply]');
      check((await replyBtn.getAttribute('aria-expanded')) === 'false', `${cfg.label}: Reply starts aria-expanded="false"`);
      await replyBtn.click();
      const rForm = comment.locator(':scope > .comment-sub > form.comment-form');
      await rForm.waitFor();
      check((await replyBtn.getAttribute('aria-expanded')) === 'true', `${cfg.label}: Reply sets aria-expanded="true"`);
      check(await page.evaluate(() => document.activeElement?.matches('.comment-sub > form.comment-form textarea')), `${cfg.label}: Reply focuses textarea`);

      // Typing a draft then clicking "1 reply" preserves the open reply form and typed text
      const rBox = rForm.locator('textarea');
      await rBox.fill('Draft reply');
      await comment.locator(':scope > .toolbar [data-creplies]').click();
      await comment.locator(':scope > .comment-sub > .comment-replies > ul.comments li.comment', { hasText: 'Existing reply' }).waitFor();
      check((await rForm.count()) === 1 && (await rBox.inputValue()) === 'Draft reply', `${cfg.label}: loading replies preserves open reply form and draft`);
      check((await comment.locator(':scope > .comment-sub > .comment-replies > ul.comments [data-creply]').getAttribute('aria-expanded')) === 'false', `${cfg.label}: loaded child reply button starts aria-expanded="false"`);

      // Second click on Reply closes the form and resets aria-expanded
      await replyBtn.click();
      check((await rForm.count()) === 0, `${cfg.label}: second click on Reply closes reply form`);
      check((await replyBtn.getAttribute('aria-expanded')) === 'false', `${cfg.label}: close resets aria-expanded="false"`);
      check(await page.evaluate(() => document.activeElement?.matches('[data-creply]')), `${cfg.label}: toggle close keeps focus on Reply`);

      // Reopen Reply: what was typed is there again. Escape closes it too, and focuses Reply
      await replyBtn.click();
      await rForm.waitFor();
      check((await rBox.inputValue()) === 'Draft reply' && (await rForm.locator('button').isEnabled()), `${cfg.label}: a reply closed and opened again keeps what was typed (${await rBox.inputValue()})`);
      await rBox.fill('Escaped draft');
      await rBox.press('Escape');
      check((await rForm.count()) === 0, `${cfg.label}: Escape closes reply form`);
      check((await replyBtn.getAttribute('aria-expanded')) === 'false', `${cfg.label}: Escape resets aria-expanded="false"`);
      check(await page.evaluate(() => document.activeElement?.matches('[data-creply]')), `${cfg.label}: Escape returns focus to Reply`);
      // A comment posted draws the list again: the closed reply stays closed, its words kept
      const topOf = page.locator('#icomments .comments-body > form.comment-form');
      await topOf.locator('textarea').fill('Top words');
      await topOf.locator('button').click();
      await page.locator('#icomments li.comment', { hasText: 'Top words' }).waitFor();
      check((await rForm.count()) === 0 && (await topOf.locator('textarea').inputValue()) === '', `${cfg.label}: after a post the box is empty and the closed reply stays closed`);
      await replyBtn.click();
      check((await rBox.inputValue()) === 'Escaped draft', `${cfg.label}: the reply's words are still there (${await rBox.inputValue()})`);
      await rBox.press('Escape');

      // Top-level comment form stays open on Escape
      const topBox = page.locator('#icomments .comments-body > form.comment-form textarea');
      await topBox.focus();
      await topBox.press('Escape');
      check((await topBox.count()) === 1, `${cfg.label}: Escape leaves top-level comment box`);

      // Submit a tag via taginput
      await page.locator('[data-htag-plus]').click();
      await inp.fill('dub');
      await inp.press('Enter');
      await page.locator('#htags .ptag[data-htag-chip="dub"]').waitFor({ state: 'attached' });
      check(sentTags.includes('dub'), `${cfg.label}: taginput submits new tag`);

      check(state.errors.length === 0, `${cfg.label}: no page errors${state.errors.length ? ': ' + state.errors.join('; ') : ''}`);
      await context.close();
    }

    // Desktop 1280px control: taginput keeps desktop width/height, Reply toggle + Escape still work
    {
      const { context, page, state } = await openSong(bZoom, 1280);
      await page.locator('[data-htag-plus]').click();
      const inp = page.locator('input.taginput[data-htag-add]');
      await inp.waitFor();
      const h = await inp.evaluate((el) => el.getBoundingClientRect().height);
      check(h < 40, `1280 desktop: taginput stays compact (${h.toFixed(1)} px)`);
      const replyBtn = page.locator('#icomments li.comment').first().locator(':scope > .toolbar [data-creply]');
      await replyBtn.click();
      const rForm = page.locator('#icomments li.comment').first().locator(':scope > .comment-sub > form.comment-form');
      await rForm.waitFor();
      await replyBtn.click();
      check((await rForm.count()) === 0, '1280 desktop: Reply toggles closed');
      check(state.errors.length === 0, '1280 desktop: no page errors');
      await context.close();
    }
  } finally {
    await bZoom.close();
  }

  // Coarse pointer at 1280 px (touch tablet in desktop layout): .taginput >= 44 px and fits at 170% zoom
  const bCoarse = await chromium.launch({ args: COARSE_ARGS });
  try {
    const { context, page, state } = await openSong(bCoarse, 1280, { mobile: true, zoom: 1.7 });
    await page.locator('[data-htag-plus]').click();
    const inp = page.locator('input.taginput[data-htag-add]');
    await inp.waitFor();
    const m = await page.evaluate(() => {
      const i = document.querySelector('input.taginput[data-htag-add]');
      const cs = getComputedStyle(i);
      const c = document.createElement('canvas').getContext('2d');
      c.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      return {
        h: i.getBoundingClientRect().height,
        textW: c.measureText(i.placeholder || '').width,
        room: i.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 20,
      };
    });
    check(m.h >= 44, `1280 coarse touch z170: taginput height >= 44 px (${m.h.toFixed(1)} px)`);
    check(m.room >= m.textW, `1280 coarse touch z170: "Add a tag…" fits with datalist room (${m.room.toFixed(1)} >= ${m.textW.toFixed(1)})`);

    // Closing a reply form via Escape while POST /comments is in flight still refreshes replies cleanly
    let releasePost;
    const postGate = new Promise((r) => { releasePost = r; });
    await context.route('**/v1/comments', async (r) => {
      if (r.request().method() === 'POST') {
        const b = r.request().postDataJSON();
        await postGate;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ post: `pubky://${ME}/pub/social/v1/posts/r1`, id: 'r1', author: ME, name: 'Owner', content: b.content, at: Date.now(), replies: 0, mine: true, parent: b.reply_to }) });
      }
      return r.fallback();
    });
    const comment = page.locator('#icomments li.comment').first();
    const replyBtn = comment.locator(':scope > .toolbar [data-creply]');
    await replyBtn.click();
    const rForm = comment.locator(':scope > .comment-sub > form.comment-form');
    await rForm.locator('textarea').fill('Sent then escaped');
    await rForm.locator('button[type="submit"], button').click();
    await rForm.locator('textarea').press('Escape');
    check((await rForm.count()) === 0, 'in-flight reply: Escape closes form before response');
    releasePost();
    await page.locator('.toast', { hasText: 'Reply posted' }).waitFor();
    await comment.locator(':scope > .comment-sub > .comment-replies > ul.comments li.comment', { hasText: 'Existing reply' }).waitFor();
    const errToast = await page.locator('.toast.error').count();
    check(errToast === 0, `in-flight reply: no error toast after closing mid-submit (${errToast})`);
    // "1 reply" pressed while the reply is being sent hides the replies and leaves its box: once posted
    // the box isn't there to be sent a second time, nor with the next Reply, and the replies show again
    const gated = (body) => { let go; const gate = new Promise((r) => { go = r; }); let sent = 0; return { go: () => go(), sent: () => sent, on: async (r) => { if (r.request().method() !== 'POST') return r.fallback(); const b = r.request().postDataJSON(); if (b.content !== body) return r.fallback(); sent++; await gate; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ post: `pubky://${ME}/pub/social/v1/posts/g`, id: 'g', author: ME, name: 'Owner', content: b.content, at: Date.now(), replies: 0, mine: true, parent: b.reply_to || b.uri }) }); } }; };
    const twice = gated('Sent once'); await context.route('**/v1/comments', twice.on);
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await replyBtn.click(); await rForm.locator('textarea').fill('Sent once'); await rForm.locator('button').click();
    await comment.locator(':scope > .toolbar [data-creplies]').click();
    const rBox = comment.locator(':scope > .comment-sub > .comment-replies'); const rBtn = comment.locator(':scope > .toolbar [data-creplies]');
    for (let i = 0; i < 100 && !twice.sent(); i++) await page.waitForTimeout(50);
    await rForm.locator('textarea').press('End'); await page.keyboard.type(' ');
    check(await rForm.locator('button').evaluate((b) => b.disabled), 'in-flight reply: typing doesn’t switch Post on while it is sent'); // (its own `disabled`: the press's aria-disabled goes with a redraw)
    await page.keyboard.press('Backspace');
    check(!(await rBox.isVisible()) && (await rBtn.getAttribute('aria-expanded')) === 'false' && (await rForm.locator('textarea').inputValue().catch(() => null)) === 'Sent once' && twice.sent() === 1, 'in-flight reply: the replies are hidden, its box stays while it is sent');
    twice.go();
    await page.waitForFunction(() => /Reply posted/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 });
    await page.waitForFunction(() => !document.querySelector('#icomments li.comment > .comment-sub > form.comment-form'), null, { timeout: 5000 }).catch(() => {});
    check((await rForm.count()) === 0, 'in-flight reply: once posted its box is gone, not there to post again');
    check(await rBox.isVisible() && (await rBtn.getAttribute('aria-expanded')) === 'true', 'in-flight reply: once posted the replies show');
    await replyBtn.click();
    check((await rForm.locator('textarea').inputValue()) === '', `in-flight reply: the next Reply starts empty (${await rForm.locator('textarea').inputValue()})`);
    await rForm.locator('textarea').press('Escape');
    // Posted, but the read of the replies after it fails: the box is empty all the same
    await page.waitForFunction(() => document.querySelector('#icomments li.comment > .toolbar [data-creplies]').textContent.trim() === '1 reply', null, { timeout: 5000 }).catch(() => {}); // (the read before is in)
    const noRead = async (r) => (r.request().method() === 'GET' && /[?&]post=/.test(r.request().url()) ? r.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"no answer"}' }) : r.fallback());
    await context.route('**/v1/comments**', noRead);
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await replyBtn.click(); await rForm.locator('textarea').fill('Posted, not read'); await rForm.locator('button').click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('no answer'), null, { timeout: 5000 }).catch(() => {});
    check((await rForm.count()) === 0 && await rBox.isVisible() && (await rBtn.textContent()).trim() === '2 replies', `a reply posted whose replies can't be read isn't left to post again, and it is counted (${await rForm.count()}, ${await rBtn.textContent()})`);
    check(await rBtn.evaluate((b) => b === document.activeElement), 'and the keyboard goes on to the replies');
    // Hidden and opened again while they still can't be read: the ones read before show all the same
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    await rBtn.click(); await rBtn.click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('no answer'), null, { timeout: 5000 }).catch(() => {});
    check(await rBox.locator('li.comment', { hasText: 'Existing reply' }).isVisible() && (await rBtn.getAttribute('aria-expanded')) === 'true', 'replies that can’t be read again: those read before show');
    await context.unroute('**/v1/comments**', noRead);
    // The list is without that reply: the next time it is opened it is read again, also after an answer
    // that has only this node's own (Pubky not read), and no more once Pubky answered
    const mine = (content) => ({ post: `pubky://${ME}/pub/social/v1/posts/${content.replace(/\W/g, '')}`, id: 'm', author: ME, name: 'Owner', content, at: Date.now(), replies: 0, mine: true });
    const kid = baseFixtures([], [])['/comments/replies'].body.comments[0];
    let reads = 0; let answer = { indexed: false, comments: [mine('Posted, not read')] }; let hold = null;
    await context.route(/\/v1\/comments\?post=/, async (r) => { if (r.request().method() !== 'GET') return r.fallback(); reads++; const a = answer; if (hold) await hold; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(a) }); });
    const readAt = async (n) => { for (let i = 0; i < 100 && reads < n; i++) await page.waitForTimeout(50); return reads === n; };
    await rBtn.click(); check(!(await rBox.isVisible()) && reads === 0, 'replies not read whole: a press hides them');
    await rBtn.click(); check(await readAt(1) && await rBox.getByText('couldn’t be read just now').waitFor({ timeout: 5000 }).then(() => true, () => false), `replies not read whole: opened again, they are read again, and an answer without Pubky's says so (${reads})`);
    check(await rBox.locator('li.comment', { hasText: 'Existing reply' }).isVisible() && await rBox.locator('li.comment', { hasText: 'Posted, not read' }).isVisible() && (await rBtn.textContent()).trim() === '2 replies', `an answer without Pubky's replies takes none away and adds your own (${await rBox.locator('li.comment').count()}, ${await rBtn.textContent()})`);
    answer = { indexed: true, comments: [kid, mine('Posted, not read')] };
    await rBtn.click(); await rBtn.click();
    check(await readAt(2) && await rBox.locator('[data-runread]').waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false) && await rBox.locator('li.comment', { hasText: 'Posted, not read' }).waitFor({ timeout: 5000 }).then(() => true, () => false) && (await rBtn.textContent()).trim() === '2 replies', `replies not read whole: the next time they are all there (${reads}, ${await rBtn.textContent()})`);
    await rBtn.click(); await rBtn.click();
    check(await rBox.isVisible() && reads === 2, `replies read whole: hidden and shown without another read (${reads})`);
    // A reply typed to one of them stays, with the keyboard in it, when the list is read again after a
    // post; and a list hidden during that read stays hidden
    // (each answer has one reply more, so its row says that the list was drawn again; the count is up at once)
    let free; const holdRead = () => { hold = new Promise((r) => { free = r; }); }; const letRead = () => { free(); hold = null; };
    const now = [kid, mine('Posted, not read')]; const posted = async (words) => { now.push(mine(words)); answer = { indexed: true, comments: [...now] }; await replyBtn.click(); await rForm.locator('textarea').fill(words); await rForm.locator('button').click(); };
    const drawn = async (words, n) => (await rBox.locator(':scope > ul > li.comment', { hasText: words }).waitFor({ state: 'attached', timeout: 5000 }).then(() => true, () => false)) && (await rBtn.textContent()).trim() === `${n} replies`;
    const notYet = async (words) => (await rBox.locator(':scope > ul > li.comment', { hasText: words }).count()) === 0;
    holdRead(); await posted('One more');
    check(await readAt(3), `a post reads the replies again (${reads})`);
    const kidBox = rBox.locator('li.comment').first(); await kidBox.locator('[data-creply]').click(); await page.keyboard.type('To the first');
    check(await notYet('One more'), 'not drawn while the read is held'); letRead(); check(await drawn('One more', 3), `and they are drawn again (${await rBtn.textContent()})`);
    check(await page.evaluate(() => { const a = document.activeElement; return !!a && a.matches('.comment-replies form.comment-form textarea') && a.value === 'To the first' && a.selectionStart === a.value.length; }), 'a reply being typed in the list stays, with the cursor in it, when the list is drawn again');
    // Sent, and the list drawn again before the answer: the box is there with its words, and can't send them twice
    const inner = gated('To the first'); await context.route('**/v1/comments', inner.on);
    const innerForm = rBox.locator('form.comment-form');
    holdRead(); await posted('Meanwhile'); check(await readAt(4), `the next post too (${reads})`);
    await innerForm.locator('button').click(); for (let i = 0; i < 100 && !inner.sent(); i++) await page.waitForTimeout(50);
    check(await notYet('Meanwhile'), 'the next one neither'); letRead(); check(await drawn('Meanwhile', 4), `a reply on its way, the list around it drawn again (${await rBtn.textContent()})`);
    check((await innerForm.locator('textarea').inputValue()) === 'To the first' && !(await innerForm.locator('button').isEnabled()) && inner.sent() === 1, `its words are there and Post is off (${inner.sent()})`);
    inner.go();
    check(await readAt(5) && await innerForm.count() === 0, `once posted that box is gone and its replies are read (${reads})`);
    holdRead(); await posted('And another'); check(await readAt(6), `replies read again after one more post (${reads})`);
    check((await rForm.count()) === 0, 'the posted reply’s box is gone while they are read');
    await rBtn.click(); check(await notYet('And another'), 'nor the one after'); letRead(); check(await drawn('And another', 5), `their count is right (${await rBtn.textContent()})`);
    check(!(await rBox.isVisible()) && (await rBtn.getAttribute('aria-expanded')) === 'false', 'replies hidden while they are read again stay hidden');
    // A comment sent, the page left before the answer: back on it the box is empty
    const away = gated('Sent and left'); await context.route('**/v1/comments', away.on);
    await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
    const top = page.locator('#icomments .comments-body > form.comment-form');
    await top.locator('textarea').fill('Sent and left'); await top.locator('button').click();
    await page.locator('[data-view="playlists"]').first().click();
    await page.waitForFunction(() => !document.querySelector('#icomments'), null, { timeout: 5000 });
    away.go();
    await page.waitForFunction(() => /Comment posted/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 });
    await page.goBack();
    await top.waitFor();
    check((await top.locator('textarea').inputValue()) === '' && !(await top.locator('button').isEnabled()) && away.sent() === 1, `a comment sent just before the page was left isn't there to post again (${await top.locator('textarea').inputValue()})`);
    // Replies never opened: a reply posted is counted though the answer after it is without Pubky's part
    await rBtn.waitFor(); const before = (await rBtn.textContent()).trim();
    answer = { indexed: false, comments: [mine('Unopened')] };
    await replyBtn.click(); await rForm.locator('textarea').fill('Unopened'); await rForm.locator('button').click();
    await rBox.locator('[data-runread]').waitFor({ timeout: 5000 }).catch(() => {});
    check(before === '1 reply' && (await rBtn.textContent()).trim() === '2 replies' && (await rBtn.getAttribute('aria-expanded')) === 'true', `a reply posted under replies never opened is counted (${before}, then ${await rBtn.textContent()})`);
    check(state.errors.length === 0, '1280 coarse touch: no page errors');
    await context.close();
  } finally {
    await bCoarse.close();
  }

  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
