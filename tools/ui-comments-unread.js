// Comments the node couldn't read on an item page. A failed read of /comments showed only the bare
// error under "Comments", with nothing to press; a thread Nexus didn't give (indexed: false, also
// every time on a node whose music from Pubky is off: no email or website) said "No comments yet." Now: a failed
// read says "Couldn’t read the comments: <reason>" with Try again; an unread thread says the
// comments from people on Pubky couldn't be read just now, with Try again, or, with Music from Pubky is off:
// with no email or website on the node, that they show up once it has one, with Add it; with one it
// keeps (Discover couldn't start from it), that they can't be read while music from Pubky is off, with Open
// Settings › Discover (not "once the node has your email or website": it has). Both open Settings ›
// Discover, the field focused, holding what the node keeps; with one kept, Discover's mark there says
// Save tries again. Try again reads them again and the focus goes to the new Try again or to the
// heading, unless the person moved on to another control during a slow read (the focus stays
// there; a comment or reply box they were typing in gets it back, the cursor where it was). Add it
// and Open Settings › Discover show their loader until Settings opens. A slow Try again read that comes back after a post doesn't draw over the comment just
// posted. A thread that was read and is empty still says "No comments yet." At 1280, 1024, 768, 360.
//   node tools/ui-comments-unread.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'comments-unread-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const ME = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const thread = (comments, indexed) => ({ body: { parent: fx.SONG, comments, indexed } });
const one = { post: `pubky://${ME}/pub/social/v1/posts/0034A`, id: '0034A', author: ME, content: 'Lovely bass line', at: Date.now() - 60000, replies: 0, mine: true, parent: fx.SONG };
const base = { '/reviews': { body: { reviews: [] } }, '/tags': { body: { tags: [], uri: fx.SONG } } };
const settings = (contact, discovery = !!contact) => ({ body: { contact, discovery, token_replaceable: true } });

const CASES = [
  { name: 'failed', comments: { body: { error: 'the node didn’t answer in time' }, status: 503 }, contact: 'me@example.com',
    says: 'Couldn’t read the comments: the node didn’t answer in time', button: 'Try again', form: false,
    then: thread([one], true), after: 'Lovely bass line' },
  { name: 'failed-again', comments: { body: { error: 'the node didn’t answer in time' }, status: 503 }, contact: 'me@example.com',
    says: 'Couldn’t read the comments', button: 'Try again', form: false, then: null },
  { name: 'unread', comments: thread([], false), contact: 'me@example.com',
    says: 'Comments from people on Pubky couldn’t be read just now.', button: 'Try again', form: true,
    then: thread([], true), after: 'No comments yet.' },
  { name: 'unread-own', comments: thread([one], false), contact: 'me@example.com',
    says: 'Comments from people on Pubky couldn’t be read just now.', button: 'Try again', form: true, list: 1 },
  { name: 'no-contact', comments: thread([], false), contact: '',
    says: 'Comments from people on Pubky show up here once the node has your email or website.', button: 'Add it', form: true, contactOpens: true },
  // a contact the node keeps but music from Pubky is off all the same (its Pinakes/Nexus clients didn't
  // start): it doesn't ask for an email or website it has; Settings › This node (Save) is where to fix it
  { name: 'discover-off', comments: thread([], false), contact: 'me@example.com', discovery: false,
    says: 'Comments from people on Pubky can’t be read while music from Pubky is off.', button: 'Open Settings › This node', form: true, contactOpens: true,
    not: 'once the node has your email or website' },
  // the node's settings didn't answer: it can't tell, so Try again
  { name: 'settings-unread', comments: thread([], false), settings: { body: { error: 'busy' }, status: 503 },
    says: 'Comments from people on Pubky couldn’t be read just now.', button: 'Try again', form: true, then: thread([one], true), after: 'Lovely bass line' },
  { name: 'read-empty', comments: thread([], true), contact: '', says: 'No comments yet.', button: null, form: true },
  // Try again, then, while the node is slow to answer, they open the hero's tag field and type: the
  // focus stays there when the read fails again (it went back to Comments' Try again)
  { name: 'moved-on', comments: { body: { error: 'the node didn’t answer in time' }, status: 503 }, contact: 'me@example.com',
    says: 'Couldn’t read the comments', button: 'Try again', form: false, movedOn: true },
  // the same, but they start a comment: the read's redraw gives the focus back to the comment box
  // with the cursor where it was (not Try again, where their next key would press it, nor the page,
  // where Space pauses), and the words stay
  { name: 'typing', comments: thread([], false), contact: 'me@example.com',
    says: 'Comments from people on Pubky couldn’t be read just now.', button: 'Try again', form: true, movedOn: true, typing: 'Nice' },
  // a reply to a listed comment, and a reply box opened with nothing typed yet (no draft to open it again)
  { name: 'typing-reply', comments: thread([one], false), contact: 'me@example.com', list: 1,
    says: 'Comments from people on Pubky couldn’t be read just now.', button: 'Try again', form: true, movedOn: true, typing: 'Nice', reply: true },
  { name: 'typing-reply-empty', comments: thread([one], false), contact: 'me@example.com', list: 1,
    says: 'Comments from people on Pubky couldn’t be read just now.', button: 'Try again', form: true, movedOn: true, typing: '', reply: true },
  // the read they pressed Try again for fails: the notice says so, the box they type in stays, focused
  { name: 'typing-fails', comments: thread([], false), contact: 'me@example.com',
    says: 'Comments from people on Pubky couldn’t be read just now.', button: 'Try again', form: true, movedOn: true, typing: 'Nice',
    then: { body: { error: 'the node didn’t answer in time' }, status: 503 }, againSays: 'Couldn’t read the comments: the node didn’t answer in time' },
  // Try again, then a comment posted while that read is still out: the slow read, coming back
  // last, doesn't draw "couldn't be read" over the comment just posted
  { name: 'post-during-retry', comments: thread([], false), contact: 'me@example.com',
    says: 'Comments from people on Pubky couldn’t be read just now.', button: 'Try again', form: true, postDuring: true },
];
const BOX = '.comments-body > form.comment-form textarea'; const REPLY_BOX = 'li.comment form.comment-form textarea';
const READ = (u) => u.pathname === '/v1/comments' && u.searchParams.has('uri');

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 1024, 768, 360]) {
      for (const c of CASES) {
        const at = `${width} ${c.name}`;
        const fixtures = { ...base, '/comments': c.comments, '/node/settings': c.settings || settings(c.contact, c.discovery) };
        const { page, context, state } = await fx.create(browser, width, { fixtures });
        try {
          await fx.go(page, '/song/lib-1');
          const sec = page.locator('#icomments');
          const drawn = await page.waitForFunction(() => { const b = document.querySelector('#icomments .comments-body'); return b && b.isConnected && !b.querySelector('.skeleton') && b.textContent.trim(); }, null, { timeout: 8000 }).then(() => true, () => false);
          check(drawn, `${at}: the comments section is drawn`);
          if (!drawn) continue;
          const text = (await sec.locator('.comments-body').innerText()).replace(/\s+/g, ' ');
          check(text.includes(c.says), `${at}: it says "${c.says}" (${text})`);
          if (c.says !== 'No comments yet.') check(!text.includes('No comments yet'), `${at}: not "No comments yet" (${text})`);
          if (c.not) check(!text.includes(c.not), `${at}: not "${c.not}" (${text})`);
          const buttons = await sec.locator('.comments-body > p button, .comments-body > .notice button').evaluateAll((bs) => bs.map((b) => b.textContent.trim()));
          check(c.button ? buttons.length === 1 && buttons[0] === c.button : !buttons.length, `${at}: ${c.button ? `one button, ${c.button}` : 'no button'} (${buttons.join(', ')})`);
          if (width < 600 && c.button && !c.movedOn && !c.postDuring) {
            const wrap = await sec.evaluate(() => {
              const box = document.querySelector('#icomments [data-cunread]');
              const btn = box && box.querySelector('button');
              if (!box || !btn) return null;
              const rects = [...box.childNodes]
                .filter((x) => x.nodeType === 3 && x.textContent.trim())
                .flatMap((t) => { const r = document.createRange(); r.selectNodeContents(t); return [...r.getClientRects()]; })
                .filter((r) => r.width > 1 && r.height > 1);
              if (!rects.length) return null;
              const lines = [];
              for (const r of rects) {
                const prev = lines[lines.length - 1];
                if (prev && Math.abs(r.top - prev.top) < 4) {
                  prev.top = Math.min(prev.top, r.top);
                  prev.bottom = Math.max(prev.bottom, r.bottom);
                } else lines.push({ top: r.top, bottom: r.bottom });
              }
              const maxLineGap = lines.slice(1).reduce((m, l, i) => Math.max(m, Math.round(l.top - lines[i].bottom)), 0);
              const br = btn.getBoundingClientRect();
              const last = lines[lines.length - 1];
              return { lineCount: lines.length, maxLineGap, btnGap: Math.round(br.top - last.bottom) };
            });
            check(!!(wrap && wrap.maxLineGap <= 6 && wrap.btnGap >= 8), `${at}: wrapped prose keeps even line spacing and button sits below (${JSON.stringify(wrap)})`);
          }
          check((await sec.locator('form.comment-form').count()) === (c.form ? 1 : 0), `${at}: ${c.form ? 'the comment form is there' : 'no comment form'}`);
          if (c.list != null) check((await sec.locator('li.comment').count()) === c.list, `${at}: ${c.list} comment listed`);
          const o = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          check(o <= 0, `${at}: nothing wider than the screen (${o})`);
          await sec.scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(SHOTS, `${c.name}-${width}.png`) });
          if (c.button && !buttons.includes(c.button)) { /* (already failed above: nothing to press) */ } else if (c.contactOpens) {
            // (Settings reads the node's settings first: the button shows it is working until it opens)
            state.delay = (v, m) => (v === '/node/settings' && m === 'GET' ? 800 : 0);
            // (looked at 60 ms in, before the page's own skeleton takes over at 120 ms: a press that
            // doesn't wait for Settings clears at once)
            const busyNow = await page.evaluate(() => new Promise((res) => {
              const b = document.querySelector('#icomments [data-ccontact]'); b.click();
              setTimeout(() => res(b.isConnected ? b.getAttribute('aria-busy') : 'gone from the page'), 60);
            }));
            check(busyNow === 'true', `${at}: ${c.button} shows its loader while Settings opens (aria-busy ${busyNow})`);
            const opened = await page.waitForFunction(() => location.pathname === '/settings/discover' && document.activeElement && document.activeElement.id === 'contact', null, { timeout: 8000 }).then(() => true, () => false);
            check(opened, `${at}: ${c.button} opens Settings › Discover with the email or website field focused (${await page.evaluate(() => location.pathname + ' ' + (document.activeElement && document.activeElement.id))})`);
            if (opened) {
              check((await page.locator('#contact').inputValue()) === c.contact, `${at}: the field holds what the node keeps ("${c.contact}")`);
              const pill = (await page.locator('#contact ~ .pill').textContent()).trim(); const want = c.contact ? 'Music from Pubky is off: Save tries again' : 'Music from Pubky is off';
              check(pill === want, `${at}: Discover's mark says "${want}" (${pill})`);
              const ow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
              check(ow <= 0, `${at}: Settings › Discover is no wider than the screen (${ow})`);
              await page.locator('#contact').scrollIntoViewIfNeeded();
              await page.screenshot({ path: path.join(SHOTS, `${c.name}-settings-${width}.png`) });
            }
          } else if (c.movedOn) {
            if (c.then) fixtures['/comments'] = c.then;
            state.delay = (v, m) => (v === '/comments' && m === 'GET' ? 1500 : 0);
            const asked = state.hits.filter((h) => h.v === '/comments').length;
            await sec.getByRole('button', { name: 'Try again' }).focus();
            await page.keyboard.press('Enter');
            let away = false;
            if (c.typing != null) {
              if (c.reply) await sec.locator('li.comment [data-creply]').click(); else await sec.locator(BOX).click();
              if (c.typing) { await page.keyboard.type(c.typing); await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft'); }
              away = true;
            } else {
              await page.locator('.ptag-add').first().click();
              const field = page.locator('#htags input[data-htag-add]').first();
              away = await field.waitFor({ timeout: 4000 }).then(() => true, () => false);
              check(away, `${at}: the hero's tag field opens`);
              if (away) { await field.click(); await page.keyboard.type('ja'); }
            }
            for (let i = 0; i < 40 && state.hits.filter((h) => h.v === '/comments').length <= asked; i++) await page.waitForTimeout(100);
            await page.waitForTimeout(2000);
            state.delay = 0;
            check(state.hits.filter((h) => h.v === '/comments').length > asked, `${at}: Try again asks for the comments again`);
            const again = ((await sec.locator('.comments-body').innerText()).replace(/\s+/g, ' '));
            check(again.includes(c.againSays || c.says), `${at}: failing again, it says so (${again})`);
            if (c.againSays) {
              check(!again.includes(c.says), `${at}: the notice it had before is replaced, not added to`);
              check((await sec.locator('[data-cagain]').count()) === 1, `${at}: one Try again`);
            }
            const f = await page.evaluate(() => { const a = document.activeElement; return a && a.matches('#htags input[data-htag-add]') ? `tag field "${a.value}"` : a && a.matches('#icomments *') ? 'Comments' : a && a.tagName; });
            if (c.typing != null) {
              const sel = c.reply ? REPLY_BOX : BOX; const cursor = Math.max(0, c.typing.length - 2);
              const valueOf = async (s) => ((await sec.locator(s).count()) ? sec.locator(s).first().inputValue() : null); // (no box at all: a FAIL, not a stuck run)
              const box = await page.evaluate((s) => { const a = document.activeElement; return a && a.matches(s) ? [a.selectionStart, a.selectionEnd] : null; }, `#icomments ${sel}`);
              check(!!box, `${at}: the focus is back in the ${c.reply ? 'reply' : 'comment'} box they were typing in (${f})`);
              check(!!box && box[0] === cursor && box[1] === cursor, `${at}: the cursor is where it was, at ${cursor} (${box})`);
              check((await valueOf(sel)) === c.typing, `${at}: what they typed is still there`);
              await page.screenshot({ path: path.join(SHOTS, `${c.name}-after-retry-${width}.png`) });
              await page.keyboard.type('!');
              const want = `${c.typing.slice(0, cursor)}!${c.typing.slice(cursor)}`;
              check((await valueOf(sel)) === want, `${at}: their next key goes on into the box (${want})`);
            } else if (away) check(f === 'tag field "ja"', `${at}: the focus stays in the tag field they moved to (${f})`);
          } else if (c.postDuring) {
            fixtures['/comments'] = thread([one], true);
            let held = null;
            await page.route(READ, (r) => { if (!held && r.request().method() === 'GET') { held = r; return undefined; } return r.fallback(); });
            await sec.getByRole('button', { name: 'Try again' }).click();
            for (let i = 0; i < 40 && !held; i++) await page.waitForTimeout(100);
            check(!!held, `${at}: Try again asks for the comments again`);
            await sec.locator('form.comment-form textarea').fill('Lovely bass line');
            await sec.locator('form.comment-form button').click();
            const posted = await page.waitForFunction(() => (document.querySelector('#icomments .comments-body') || {}).textContent?.includes('Lovely bass line'), null, { timeout: 6000 }).then(() => true, () => false);
            check(posted, `${at}: the posted comment is listed`);
            if (held) await held.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(thread([], false).body) });
            await page.waitForTimeout(800);
            const now = (await sec.locator('.comments-body').innerText()).replace(/\s+/g, ' ');
            check(now.includes('Lovely bass line') && !now.includes(c.says), `${at}: the slow Try again read doesn't draw over it (${now})`);
          } else if (c.button === 'Try again') {
            if (c.then) fixtures['/comments'] = c.then;
            const asked = state.hits.filter((h) => h.v === '/comments').length;
            await sec.getByRole('button', { name: 'Try again' }).focus();
            await page.keyboard.press('Enter');
            for (let i = 0; i < 40 && state.hits.filter((h) => h.v === '/comments').length <= asked; i++) await page.waitForTimeout(100);
            await page.waitForTimeout(400);
            check(state.hits.filter((h) => h.v === '/comments').length > asked, `${at}: Try again asks for the comments again`);
            const now = (await sec.locator('.comments-body').innerText()).replace(/\s+/g, ' ');
            if (c.then) {
              check(now.includes(c.after), `${at}: after Try again it shows "${c.after}" (${now})`);
              check(!now.includes(c.says), `${at}: and the notice is gone`);
              const f = await page.evaluate(() => { const a = document.activeElement; return a && a.matches('#icomments h3') ? 'heading' : a && a.tagName; });
              check(f === 'heading', `${at}: the focus goes to the Comments heading (${f})`);
            } else {
              check(now.includes(c.says), `${at}: failing again, it still says so (${now})`);
              const f = await page.evaluate(() => { const a = document.activeElement; return a && a.matches('#icomments [data-cagain]') ? 'try again' : a && a.tagName; });
              check(f === 'try again', `${at}: the focus is on the new Try again (${f})`);
            }
          }
          check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
