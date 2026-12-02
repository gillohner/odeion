// The copy dialog's totals line when the count fails. A count asked while the connection to the node
// was down said "Not connected to the node, so nothing was changed. Try again when it is back." (the
// words for a change that waited in vain; a count changes nothing, and its Try again is right there),
// and on a phone the 44 px Try again inside those wrapped words opened a gap between their lines: the
// line grew from 44 to 61 px and Cancel/Copy moved down. Now the count says "Not connected to the
// node.", and on a phone the words wrap in their own column with Try again beside them, in a line
// two lines of words tall from the start (lh: it follows Android's text zoom).
//   * a song's ⋯ › Copy to my homeserver, the count held ("Counting…"), then the node not answering
//     ("Can’t reach the node."), then Try again with the connection down, then Try again once it is
//     back and the count answers;
//   * 360 and 412 px (phone shell): the line stays as tall as while counting (44 px), Copy doesn't
//     move, Try again is a 44 px target on the same row as the words and right of them;
//   * 360 px at 130 and 150 % text zoom (Android's larger font sizes): the words wrap to two lines
//     beside Try again and the line was already that tall while counting, so Copy doesn't move;
//   * 1280 px: the same words; Copy doesn't move.
// Real candidate assets on the fixture origin (ui-fixture.js).
//   node tools/ui-phone-copy-totals.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-copy-totals-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0; let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };

const KEY = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
const fixtures = { '/pubky': { body: { user: 'pubky' + KEY, unsynced: 0, needs_resign: false, sync: null } } };
// (a song the node knows by its MusicBrainz entry: only such a song can be copied)
const tracks = [{ ...fx.track, canonical: [{ kind: 'recording', mbid: fx.track.mbid }] }];

// The totals line, its words, its Try again and Copy, as drawn
const look = (page) => page.evaluate(() => {
  const box = (n) => { if (!n || !n.getClientRects().length) return null; const r = n.getBoundingClientRect(); return { top: Math.round(r.top * 10) / 10, bottom: Math.round(r.bottom * 10) / 10, left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, h: Math.round(r.height * 10) / 10 }; };
  const t = document.querySelector('#copytotals'); const d = document.querySelector('dialog.dialog[open]');
  return {
    text: t ? t.textContent.trim() : null,
    words: t && t.querySelector('.warn-text') ? t.querySelector('.warn-text').textContent.trim() : null,
    line: box(t), wordsBox: box(t && t.querySelector('.warn-text')), retry: box(document.querySelector('#copyretot')), go: box(document.querySelector('#copygo')),
    goOff: document.querySelector('#copygo') ? document.querySelector('#copygo').disabled : null,
    over: d ? d.scrollWidth - d.clientWidth : null, pageOver: document.documentElement.scrollWidth - innerWidth,
    shell: document.documentElement.dataset.shell || '',
  };
});
// Android's font size as the app's WebView applies it (text zoom; as tools/ui-dense-row-text-zoom.js)
const ZOOM_ARGS = ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'];
const textZoom = (page, k) => page.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });
const until = (page, fn, arg, ms = 8000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true, () => false);

(async () => {
  const plain = await chromium.launch(); const zoomed = await chromium.launch({ args: ZOOM_ARGS });
  try {
    // (and 360 px at Android's larger font sizes, which the app's WebView applies as text zoom: there
    // the words alone no longer fit beside Try again and wrap in their column)
    for (const [width, k] of [[360, 1], [412, 1], [1280, 1], [360, 1.3], [360, 1.5]]) {
      const phone = width < 600; const at = `${width}px${k !== 1 ? ` at ${Math.round(k * 100)} % text zoom` : ''}`; const tag = `${width}${k !== 1 ? `-zoom${Math.round(k * 100)}` : ''}`;
      const browser = k !== 1 ? zoomed : plain;
      const { context, page, state } = await fx.create(browser, width, { mobile: phone, fixtures, tracks });
      try {
        // The node's events socket: a snapshot (the page has been connected), then dropped on demand;
        // while `down`, a new socket is closed at once
        let down = false; const socks = [];
        await context.routeWebSocket(/\/v1\/events/, (ws) => {
          if (down) { ws.close(); return; }
          socks.push(ws);
          ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        });
        // The count (a dry run): held, then not answered; `answer` makes it count
        let letGo; const held = new Promise((res) => { letGo = res; }); let answer = false;
        await page.route('**/v1/pubky/files/upload', async (r) => {
          if (answer) return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ total: 1, bytes_total: 30e6, skipped: 0 }) });
          await held; return r.abort();
        });
        await fx.go(page, '/tracks');
        if (k !== 1) await textZoom(page, k);
        await page.waitForSelector('#tracklist .track');
        const more = page.locator('#tracklist .track:nth-child(1) [data-act="more"]').first();
        if (phone) await more.tap({ force: true }); else { await page.locator('#tracklist .track').first().hover(); await more.click({ force: true }); }
        const item = page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Copy to my homeserver' });
        await item.waitFor({ timeout: 5000 }).catch(() => {});
        await item.click().catch(() => {});
        await until(page, () => /Counting/.test((document.querySelector('#copytotals') || {}).textContent || ''));
        const counting = await look(page);
        check(/Counting/.test(counting.text || ''), `${at}: the copy dialog counts the song (${JSON.stringify(counting.text)})`);
        check(counting.shell === (phone ? 'phone' : 'desktop'), `${at}: the ${phone ? 'phone' : 'desktop'} layout (${counting.shell})`);

        letGo();
        await until(page, () => !!document.querySelector('#copyretot'));
        const short = await look(page);
        check(short.words === 'Can’t reach the node.', `${at}: a count the node didn't answer says so (${JSON.stringify(short.words)})`);
        await page.locator('dialog.dialog[open]').screenshot({ path: path.join(SHOTS, `after-copy-short-${tag}.png`) }).catch(() => {});

        // The connection drops; Try again waits for it (8 s), then gives up
        down = true; socks.forEach((s) => s.close());
        await page.waitForTimeout(400);
        await page.locator('#copyretot').click();
        const said = await until(page, () => /Not connected/.test((document.querySelector('#copytotals') || {}).textContent || ''), null, 15000);
        const off = await look(page);
        check(said && off.words === 'Not connected to the node.', `${at}: a count asked with the connection down says only "Not connected to the node." (${JSON.stringify(off.words)})`);
        check(!/nothing was changed|when it is back/.test(off.text || ''), `${at}: not the words for a change that waited (${JSON.stringify(off.text)})`);
        check(!!off.retry && off.goOff === true, `${at}: Try again is there and Copy is off (${!!off.retry}, ${off.goOff})`);
        await page.locator('dialog.dialog[open]').screenshot({ path: path.join(SHOTS, `after-copy-down-${tag}.png`) }).catch(() => {});
        for (const [name, l] of [['the node not answering', short], ['the connection down', off]]) {
          check(!!l.go && !!counting.go && Math.abs(l.go.top - counting.go.top) < 1, `${at}, ${name}: Copy stays where it was while counting (${counting.go && counting.go.top} then ${l.go && l.go.top})`);
          check(l.over <= 0 && l.pageOver <= 0, `${at}, ${name}: nothing scrolls sideways (dialog ${l.over}, page ${l.pageOver})`);
          if (!phone) continue;
          check(!!l.line && !!counting.line && Math.abs(l.line.h - counting.line.h) < 1 && l.line.h >= 44, `${at}, ${name}: the totals line is as tall as while counting (${counting.line && counting.line.h} then ${l.line && l.line.h} px)`);
          check(!!l.retry && l.retry.h >= 44, `${at}, ${name}: Try again is a 44 px target (${l.retry && l.retry.h} px)`);
          const mid = (b) => (b.top + b.bottom) / 2;
          check(!!l.retry && !!l.wordsBox && Math.abs(mid(l.retry) - mid(l.wordsBox)) < 3 && l.retry.left >= l.wordsBox.right, `${at}, ${name}: Try again is beside the words, on their row (words ${JSON.stringify(l.wordsBox)}, Try again ${JSON.stringify(l.retry)})`);
        }

        // Back: the page reconnects; Try again counts
        down = false; answer = true;
        const back = await until(page, () => document.querySelector('#conn') && document.querySelector('#conn').dataset.state === 'connected', null, 10000);
        await page.waitForTimeout(300);
        await page.locator('#copyretot').click();
        const counted = await until(page, () => /1 file/.test((document.querySelector('#copytotals') || {}).textContent || ''), null, 12000);
        const done = await look(page);
        check(counted && done.goOff === false && !done.retry, `${at}: once the connection is back (${back}), Try again counts and Copy is on (${JSON.stringify(done.text)}, off ${done.goOff})`);
        check(!!done.go && Math.abs(done.go.top - counting.go.top) < 1, `${at}: Copy is still where it was (${counting.go.top} then ${done.go && done.go.top})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
      } finally { await context.close(); }
    }
  } finally { await plain.close(); await zoomed.close(); }
  console.log(`${passed} ok, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
})();
