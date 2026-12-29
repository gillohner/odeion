// The Tag dialog for picked songs speaks of one song as one: its button says "Tag song" (not "Tag songs"),
// and a song that couldn't be tagged says "Not tagged: …" (not "No songs tagged (1 need …)"). Two songs keep
// the plural. The dialog has no "Tap a tag below" line: below it there may be no tags to tap.
//   node tools/ui-tag-dialog-one-song.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'tag-dialog-one-song-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
// (every wait has an end: a request the page never sends turns the test red at that line)
const within = (p, what, ms = 15000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out: ${what}`)), ms))]);

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 768, 412]) {
      const at = width < 600 ? `${width} phone` : `${width}`;
      const { context, page, state } = await fx.create(browser, width, { role: 'owner', tracks: [fx.track, fx.track2], mobile: width < 600 });
      // POST /tags/tracks (tags.rs bulk): the next answer each time one is sent
      const answers = [];
      const sent = [];
      await page.route('**/v1/tags/tracks', (r) => {
        sent.push(r.request().postDataJSON());
        return r.fulfill({ json: answers.shift() || { tagged: 0 } });
      });
      const dialog = () => page.evaluate(() => {
        const d = document.querySelector('dialog.tagdialog');
        return d ? { h2: d.querySelector('h2')?.textContent.trim(), btn: d.querySelector('#tdadd')?.textContent.trim(), body: d.querySelector('#tdbody')?.textContent.trim(), text: d.innerText, msg: d.querySelector('#tdmsg')?.textContent.trim() } : null;
      });
      const submit = async (label, answer) => {
        answers.push(answer);
        const n = sent.length;
        await page.fill('#tdinput', label);
        await page.click('#tdadd');
        const end = Date.now() + 15000;
        while (sent.length === n) {
          if (Date.now() > end) throw new Error('timed out: POST /tags/tracks');
          await page.waitForTimeout(50);
        }
      };
      const openTag = async (all) => {
        await fx.go(page, '/album/lib-7');
        await page.waitForSelector('[data-selstart]');
        await page.click('[data-selstart]');
        await page.waitForSelector('.selbox input');
        if (all) await page.click('.selbar [data-sel="all"]');
        else await page.locator('.selbox input').first().check();
        await page.click('.selbar [data-sel="tag"]');
        await page.waitForSelector('dialog.tagdialog #tdinput');
      };

      // 1. One song picked: one song in the heading and the button, no "Tap a tag below"
      await openTag(false);
      let d = await dialog();
      await page.screenshot({ path: path.join(SHOTS, `one-song-${width}.png`) });
      check(d && d.h2 === 'Tag 1 song' && d.btn === 'Tag song', `${at}: one song picked: heading "Tag 1 song", button "Tag song" (${JSON.stringify(d && { h2: d.h2, btn: d.btn })})`);
      check(d && !/Tap a tag below/.test(d.text) && d.body === '', `${at}: one song picked: no "Tap a tag below" line (${JSON.stringify(d && d.body)})`);

      // 2. It needs a match first: said for one song, the dialog stays
      await submit('calm', { tagged: 0, skipped_no_identity: 1 });
      await within(page.waitForFunction(() => (document.querySelector('#tdmsg')?.textContent || '').trim()), 'the dialog message after an unmatched song');
      d = await dialog();
      check(d && d.msg === 'Not tagged: it needs a MusicBrainz match first.', `${at}: one unmatched song: "Not tagged: it needs a MusicBrainz match first." (${d && d.msg})`);
      check(sent.at(-1)?.track_ids?.length === 1 && sent.at(-1).track_ids[0] === 1 && sent.at(-1).label === 'calm', `${at}: the one picked song is sent (${JSON.stringify(sent.at(-1))})`);

      // 3. The homeserver refused it: said for one song
      await submit('calm', { tagged: 0, refused: 1 });
      await within(page.waitForFunction(() => /refused/.test(document.querySelector('#tdmsg')?.textContent || '')), 'the refused message');
      d = await dialog();
      check(d && d.msg === 'Not tagged: your homeserver refused this tag.', `${at}: one refused song: "Not tagged: your homeserver refused this tag." (${d && d.msg})`);

      // 4. Tagged: the dialog closes and the toast says one song
      await submit('calm', { tagged: 1 });
      await within(page.waitForFunction(() => !document.querySelector('dialog.tagdialog')), 'the dialog to close after tagging');
      const toast = (await page.textContent('#toast')) || '';
      check(/Tagged 1 song #calm/.test(toast), `${at}: one song tagged: toast "Tagged 1 song #calm" (${toast.trim()})`);

      // 5. Two songs picked: the plural stays
      await openTag(true);
      d = await dialog();
      await page.screenshot({ path: path.join(SHOTS, `two-songs-${width}.png`) });
      check(d && d.h2 === 'Tag 2 songs' && d.btn === 'Tag songs', `${at}: two songs picked: heading "Tag 2 songs", button "Tag songs" (${JSON.stringify(d && { h2: d.h2, btn: d.btn })})`);
      check(d && !/Tap a tag below/.test(d.text), `${at}: two songs picked: no "Tap a tag below" line`);
      await submit('calm', { tagged: 0, skipped_no_identity: 2 });
      await within(page.waitForFunction(() => (document.querySelector('#tdmsg')?.textContent || '').trim()), 'the dialog message after two unmatched songs');
      d = await dialog();
      check(d && d.msg === 'No songs tagged (2 need a MusicBrainz match first).', `${at}: two unmatched songs: "No songs tagged (2 need a MusicBrainz match first)." (${d && d.msg})`);
      check(sent.at(-1)?.track_ids?.length === 2, `${at}: both picked songs are sent (${JSON.stringify(sent.at(-1))})`);
      await page.keyboard.press('Escape');
      await within(page.waitForFunction(() => !document.querySelector('dialog.tagdialog')), 'the dialog to close on Escape');
      await fx.cleanCopy(page);
      check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} checks failed` : 'All tag dialog one-song checks passed');
  process.exit(failed ? 1 : 0);
})();
