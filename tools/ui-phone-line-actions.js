// A line's one way on is a full 44 px target on a phone, as its Try again is (.again, .notice.retry):
// Comments' "show up here once the node has your email or website. Add it" and "can’t be read while
// music from Pubky is off. Open Settings › Discover", and Home's "Trending music, tags and picks … Add it"
// were 40 px (.btn.sm) on a phone. And the copy dialog's totals line: "Counting…" failing put a
// 44 px Try again in a 2.6em line, so Copy (and Cancel) moved down; on a phone the line is now as
// tall as its Try again from the start.
//   * Comments on a song page, Music from Pubky is off, with no email or website, and with one;
//   * Home, every Pubky row saying the node needs an email or website (no Get started step for it);
//   * a song's ⋯ › Copy to my homeserver, the dry run held ("Counting…") and then failing;
//   * Home signed out: a row that needs a Pubky sign-in ("Sign in with Pubky Ring to see …") ends in
//     one "Sign in" (before, "Sign in with Pubky Ring" again, 40 px on a phone), which opens Settings;
//   at 360 and 412 px (phone shell) each button is >= 44 px and Copy stays where it was; at 1280 px
//   the buttons keep their desktop size. Real candidate assets on the fixture origin (ui-fixture.js).
//   node tools/ui-phone-line-actions.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-line-actions-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const KEY = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const PUBKY = ['trending-songs', 'trending-albums', 'trending-artists', 'following', 'tags', 'concerts', 'podcasts', 'yours', 'new'];
const needs = (name) => ({ section: name, items: [], tags: [], needs: 'contact', note: 'Set the upstream contact in Settings to see what Pubky knows.' });
const fixtures = {
  '/pubky': { body: { user: KEY, unsynced: 0, needs_resign: false, sync: null } },
  '/comments': { body: { parent: fx.SONG, comments: [], indexed: false } },
  '/reviews': { body: { reviews: [] } },
  '/tags': { body: { tags: [], uri: fx.SONG } },
  '/me/first-steps': { body: { show: true, hidden: false, steps: [{ id: 'play', done: false, optional: false }] } },
  '/library/home': { body: { recently_played: [], recently_added: [], forgotten: [] } },
  '/listenbrainz': { body: { connected: false } },
  '/library/folders/suggest': { body: [] },
  ...Object.fromEntries(PUBKY.map((n) => [`/home/${n}`, { body: needs(n) }])),
};
// (a song the node knows by its MusicBrainz entry: only such a song can be copied)
const tracks = [{ ...fx.track, canonical: [{ kind: 'recording', mbid: fx.track.mbid }] }];
const settings = (contact) => JSON.stringify({ contact, discovery: false, token_replaceable: true });

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [360, 412, 1280]) {
      const phone = width < 600; const at = `${width}px`;
      const { context, page, state } = await fx.create(browser, width, { mobile: phone, fixtures, tracks });
      const h = (sel) => page.evaluate((q) => { const b = document.querySelector(q); if (!b || !b.getClientRects().length) return null; const r = b.getBoundingClientRect(); return { h: Math.round(r.height * 10) / 10, top: Math.round(r.top * 10) / 10, text: b.textContent.trim(), shell: document.documentElement.dataset.shell || '' }; }, sel);
      const target = (m, what) => {
        if (!m) { check(false, `${at}: ${what} is drawn`); return; }
        if (phone) check(m.h >= 44, `${at}: ${what} is a 44 px target on a phone (${m.h} px, shell ${m.shell})`);
        else check(m.h < 44, `${at}: ${what} keeps its desktop size (${m.h} px)`);
      };
      try {
        // Comments, Music from Pubky is off: no email or website (Add it), then one the node keeps (Open Settings › This node)
        for (const [contact, label] of [['', 'Add it'], ['me@example.com', 'Open Settings › This node']]) {
          await page.unroute('**/v1/node/settings').catch(() => {});
          await page.route('**/v1/node/settings', (r) => r.fulfill({ contentType: 'application/json', body: settings(contact) }));
          await fx.go(page, '/song/lib-1');
          const sel = '#icomments [data-ccontact]';
          await page.locator(sel).waitFor({ timeout: 8000 }).catch(() => {});
          await page.locator(sel).scrollIntoViewIfNeeded().catch(() => {});
          const m = await h(sel);
          check(!!m && m.text === label, `${at}: Comments with Music from Pubky is off${contact ? ' and an email' : ''} say ${label} (${m && JSON.stringify(m.text)})`);
          target(m, `Comments' ${label}`);
          await page.locator('#icomments').screenshot({ path: path.join(SHOTS, `comments-${contact ? 'discover' : 'add'}-${width}.png`) }).catch(() => {});
        }
        await page.unroute('**/v1/node/settings').catch(() => {});

        // Home: the one line in the Pubky rows' place
        await fx.go(page, '/');
        await page.locator('#h-needcontact:not([hidden]) button').waitFor({ timeout: 8000 }).catch(() => {});
        const home = await h('#h-needcontact button');
        check(!!home && home.text === 'Add it', `${at}: Home says Add it in the Pubky rows' place (${home && JSON.stringify(home.text)})`);
        target(home, 'Home\'s Add it');
        await page.locator('#h-needcontact').screenshot({ path: path.join(SHOTS, `home-add-${width}.png`) }).catch(() => {});
        const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        check(over <= 0, `${at}: Home is no wider than the screen (${over} px over)`);

        // The copy dialog from a song's ⋯: its totals counting, then the count failing
        let let_go; const held = new Promise((res) => { let_go = res; });
        await page.route('**/v1/pubky/files/upload', async (r) => { await held; await r.abort(); });
        await fx.go(page, '/tracks');
        await page.waitForSelector('#tracklist .track');
        const more = page.locator('#tracklist .track:nth-child(1) [data-act="more"]').first();
        if (phone) await more.tap({ force: true }); else { await page.locator('#tracklist .track').first().hover(); await more.click({ force: true }); }
        const item = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Copy to my homeserver' });
        await item.waitFor({ timeout: 5000 }).catch(() => {});
        await item.click().catch(() => {});
        await page.waitForFunction(() => /Counting/.test((document.querySelector('#copytotals') || {}).textContent || ''), null, { timeout: 8000 }).catch(() => {});
        const counting = await h('#copytotals'); const goBefore = await h('#copygo');
        check(!!counting && /Counting/.test(counting.text), `${at}: the copy dialog counts the song (${counting && JSON.stringify(counting.text)})`);
        await page.locator('dialog.dialog[open]').screenshot({ path: path.join(SHOTS, `copy-counting-${width}.png`) }).catch(() => {});
        let_go();
        await page.locator('#copyretot').waitFor({ timeout: 8000 }).catch(() => {});
        const failedLine = await h('#copytotals'); const goAfter = await h('#copygo');
        check(!!failedLine && /reach the node/.test(failedLine.text), `${at}: the totals say the count couldn't reach the node (${failedLine && JSON.stringify(failedLine.text)})`);
        target(await h('#copyretot'), 'the copy totals\' Try again');
        if (phone && counting && failedLine) check(counting.h >= 44 && Math.abs(failedLine.h - counting.h) < 1, `${at}: the totals line is as tall counting as failed (${counting.h} then ${failedLine.h} px)`);
        check(!!goBefore && !!goAfter && Math.abs(goAfter.top - goBefore.top) < 1, `${at}: Copy stays where it was when counting fails (${goBefore && goBefore.top} then ${goAfter && goAfter.top})`);
        await page.locator('dialog.dialog[open]').screenshot({ path: path.join(SHOTS, `copy-failed-${width}.png`) }).catch(() => {});
        check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }

      // Home signed out: a row that needs a Pubky sign-in says so in the node's words, then one button
      // "Sign in" (before, "Sign in with Pubky Ring" right after the same words, 40 px on a phone)
      const signedOut = { ...fixtures, '/pubky': { body: { user: null } } };
      for (const n of ['following', 'yours']) signedOut[`/home/${n}`] = { body: { section: n, items: [], tags: [], needs: 'pubky', note: n === 'yours' ? 'Sign in with Pubky Ring to see what you tagged.' : 'Sign in with Pubky Ring to see what people you follow tag.' } };
      const out = await fx.create(browser, width, { mobile: phone, fixtures: signedOut, tracks });
      try {
        const p = out.page;
        await fx.go(p, '/');
        for (const row of ['following', 'yours']) {
          const sel = `#h-${row} [data-home-signin]`;
          await p.locator(sel).waitFor({ timeout: 8000 }).catch(() => {});
          await p.locator(sel).scrollIntoViewIfNeeded().catch(() => {});
          const m = await p.evaluate((q) => { const b = document.querySelector(q); if (!b || !b.getClientRects().length) return null; const r = b.getBoundingClientRect(); const card = b.closest('.card'); return { h: Math.round(r.height * 10) / 10, text: b.textContent.trim(), card: card ? card.textContent.replace(/\s+/g, ' ').trim() : '', shell: document.documentElement.dataset.shell || '' }; }, sel);
          check(!!m && m.text === 'Sign in', `${at}: Home's ${row} row says Sign in (${m && JSON.stringify(m.text)})`);
          check(!!m && (m.card.match(/Pubky Ring/g) || []).length === 1, `${at}: its card says Pubky Ring once (${m && JSON.stringify(m.card)})`);
          if (!m) check(false, `${at}: Home's ${row} Sign in is drawn`);
          else if (phone) check(m.h >= 44, `${at}: Home's ${row} Sign in is a 44 px target on a phone (${m.h} px, shell ${m.shell})`);
          else check(m.h < 44, `${at}: Home's ${row} Sign in keeps its desktop size (${m.h} px)`);
          if (row === 'yours') await p.locator(`#h-${row} .card`).screenshot({ path: path.join(SHOTS, `home-signin-${width}.png`) }).catch(() => {});
        }
        const over = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        check(over <= 0, `${at}: signed-out Home is no wider than the screen (${over} px over)`);
        await p.locator('#h-yours [data-home-signin]').click().catch(() => {});
        await p.waitForURL(/\/settings/, { timeout: 5000 }).catch(() => {});
        check(/\/settings/.test(new URL(p.url()).pathname), `${at}: Sign in opens Settings, where the sign-in is (${new URL(p.url()).pathname})`);
        check(!out.state.errors.length, `${at}: signed-out Home, no page errors (${out.state.errors.join(' | ')})`);
      } finally { await out.context.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
