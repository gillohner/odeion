// Settings › People & access on phones and tablets (UX sweep 2026-11-01, S1–S5; tablets have the desktop layout;
// the whole screen against fixtures: tools/ui-people-access.js):
// - Add someone is three radio cards, one line each, and only the chosen one's details show;
// - someone added by their key: the page says what to send them (this node's address, log in with Pubky Ring);
// - the key field takes a paste, a typed key or a scanned QR code in any spelling Pubky apps show (also `pubky<key>/…`, `pubky<key>?…`),
//   holds the bare key then, and says so at the field when it isn't a key;
//   other clipboard text never lands in the field, and a browser that can't read QR codes turns the camera off and says so;
// - on phones each section folds (its title still a heading), what was open stays open when the page reloads after an action,
//   and the folds follow a phone turned into a tablet and back, keeping what was typed;
// - Play to says "Only you" instead of "Nobody";
// - tag chips are 40 px to touch;
// - the song page's Tags say they are public.
// /v1/people, the party, the clipboard and the camera are mocked or stubbed here.
//   node tools/ui-people.js <api token> <node URL>
const assert = require('node:assert/strict');
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const TOKEN = process.argv[2] || 'ci-token';
const BASE = process.argv[3] || 'http://127.0.0.1:7788';
const KEY = 'pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy';
const KEY2 = 'o3ftkuxjd9k6zgnc4hhbhbg5jusubr4zqyb1dtzi8hhm3hf5wbmy';
// A field's value, polled from here: the page's CSP has no 'unsafe-eval', so page.waitForFunction
// could fail its first check with an EvalError (a CI flake)
const valueBecomes = async (field, want, ms = 5000) => { const end = Date.now() + ms; let v = await field.inputValue(); while (v !== want && Date.now() < end) { await new Promise((r) => setTimeout(r, 50)); v = await field.inputValue(); } assert.equal(v, want); };
const PEOPLE = { homeserver: { configured: true, reachable: true, version: '0.6.0', users: 1, disk_used_mb: 2, public_key: KEY }, people: [], invites: [] };
(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [390, 768]) {
      const phone = width < 600;
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce', hasTouch: width < 1025, isMobile: phone, permissions: ['clipboard-read', 'clipboard-write'] });
      await ctx.addInitScript((t) => {
        localStorage.setItem('pm.token', t); localStorage.setItem('pm.zone', 'browser');
        // A camera that sees a QR code with whatever window.__scanValue holds
        // (window.__detectorThrows: a browser with the API that can't read QR codes)
        window.BarcodeDetector = class { constructor() { if (window.__detectorThrows) throw new TypeError('qr_code is not supported'); } async detect() { return window.__scanValue ? [{ rawValue: window.__scanValue }] : []; } };
        const cam = async () => { const c = document.createElement('canvas'); c.width = 64; c.height = 64; c.getContext('2d').fillRect(0, 0, 64, 64); window.__cam = c.captureStream(5); return window.__cam; };
        if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = cam; else Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: cam } });
      }, TOKEN);
      const page = await ctx.newPage();
      const errors = []; page.on('pageerror', (e) => errors.push(e.message));
      const sent = [];
      await page.route(/\/v1\/people(\?.*)?$/, (r) => r.fulfill({ json: PEOPLE }));
      await page.route(/\/v1\/people\/zones$/, (r) => r.fulfill({ json: { zones: [] } }));
      await page.route(/\/v1\/party$/, (r) => r.fulfill({ json: [] }));
      await page.route(/\/v1\/people\/invites$/, (r) => { sent.push(r.request().postDataJSON()); return r.fulfill({ json: { id: 'i1', access: 'music', created_at: 1 } }); });
      await page.goto(`${BASE}/settings/people`);
      const box = page.locator('#peoplebox');
      await box.locator('.ways .way').first().waitFor();

      // S1: three cards, no select; the chosen one's details only
      assert.equal(await box.locator('.ways .way').count(), 3, 'three kinds as cards');
      assert.equal(await box.locator('select#pinvaccess').count(), 0, 'no select');
      const shownMore = () => box.locator('.way-more:visible').count();
      assert.equal(await shownMore(), 1, 'one kind’s details at a time');
      assert.equal(await box.locator('#pinvkeyrow').isVisible(), false, 'no key field for a homeserver invite');
      await box.locator('.way', { hasText: 'Music only' }).click();
      assert.equal(await shownMore(), 1);
      assert.match(await box.locator('.way.on').textContent(), /Music only.*elsewhere.*Added by their key/s, 'the chosen card says the rest');
      assert.equal(await box.locator('#pinvquota').isVisible(), false);
      assert.equal(await box.locator('#pinvkeyrow').isVisible(), true);

      // S2: on phones the sections fold, Add someone open while nobody is added, Party shut
      if (phone) {
        assert.equal(await box.locator('details[data-fold="invite"]').getAttribute('open'), '', 'Add someone open');
        assert.equal(await box.locator('details[data-fold="party"][open]').count(), 0, 'Party shut');
        assert.equal(await box.locator('#ptgo').isVisible(), false);
        assert.equal(await page.getByRole('heading', { name: 'Party' }).count(), 1, 'a fold’s title is still a heading');
        await box.locator('details[data-fold="party"] > summary').click();
        assert.equal(await box.locator('details[data-fold="party"][open]').count(), 1, 'Party opens');
      } else {
        assert.equal(await box.locator('[data-fold]').count(), 0, 'no folds off phones');
        assert.equal(await box.locator('.set-h', { hasText: 'Party' }).isVisible(), true);
      }

      // The key: a wrong one is said at the field, and nothing is sent
      const key = box.locator('#pinvkey');
      await key.fill('not a key'); await key.dispatchEvent('change');
      assert.equal(await box.locator('#pinvkeyerr').isVisible(), true, 'a wrong key is said at the field');
      await box.locator('#pinvgo').click(); await page.waitForTimeout(150);
      assert.equal(sent.length, 0, 'nothing sent for a wrong key');
      // Paste: what isn't a key never lands in the field; a profile link pastes as its key
      await key.fill('');
      await page.evaluate(() => navigator.clipboard.writeText('my bank password'));
      await box.locator('#pinvpaste').click();
      await page.locator('#toast', { hasText: 'no Pubky key' }).waitFor();
      assert.equal(await key.inputValue(), '', 'the clipboard’s other text stays out of the field');
      await page.evaluate((k) => navigator.clipboard.writeText(`pubky://${k}/pub/social/v1/profile.json`), KEY);
      await box.locator('#pinvpaste').click();
      await valueBecomes(key, KEY);
      assert.equal(await box.locator('#pinvkeyerr').isVisible(), false);
      // The same with the pubky prefix and no "://" (as Pubky apps copy a link), and a key with a query or a slash after it
      for (const pasted of [`pubky${KEY2}/pub/social/v1/profile.json`, `pubky${KEY2}/`, `pubky${KEY2}?from=ring`, `pubky${KEY2}#top`]) {
        await key.fill('');
        await page.evaluate((t) => navigator.clipboard.writeText(t), pasted);
        await box.locator('#pinvpaste').click();
        await valueBecomes(key, KEY2);
        assert.equal(await box.locator('#pinvkeyerr').isVisible(), false, `no error for ${pasted.slice(0, 12)}…${pasted.slice(57)}`);
      }
      // Typed in by hand, the same form is taken as a key, not said to be wrong
      // (the field then holds the bare key, the one Add sends)
      await key.fill(`pubky${KEY}/pub/social/v1/profile.json`); await key.dispatchEvent('change');
      assert.equal(await box.locator('#pinvkeyerr').isVisible(), false, 'a typed pubky<key>/… is a key');
      await valueBecomes(key, KEY);
      // Scan, in a browser that can't read QR codes: the camera goes off and it says why
      await key.fill('');
      await page.evaluate(() => { window.__detectorThrows = true; });
      await box.locator('#pinvscan').click();
      const scanner = page.getByRole('dialog', { name: 'Scan their key' });
      await scanner.locator('[data-scanmsg]', { hasText: 'can’t read QR codes' }).waitFor();
      assert.equal(await page.evaluate(() => window.__cam.getTracks().every((t) => t.readyState === 'ended')), true, 'the camera is off');
      await scanner.locator('[data-scanclose]').click();
      assert.equal(await page.locator('dialog.scan-dialog').count(), 0);
      await page.evaluate(() => { window.__detectorThrows = false; });
      // Scan: a QR code of a profile link (pubky<key>/pub/…) gives its key
      await page.evaluate((k) => { window.__scanValue = `pubky${k}/pub/social/v1/profile.json`; }, KEY);
      await box.locator('#pinvscan').click();
      await valueBecomes(key, KEY);
      assert.equal(await page.locator('dialog.scan-dialog').count(), 0, 'the scanner closes on a profile link');
      assert.equal(await box.locator('#pinvkeyerr').isVisible(), false, 'no error for a scanned pubky<key>/…');
      await key.fill('');
      // Scan: the camera sees a QR code with the key
      await page.evaluate((k) => { window.__scanValue = `pubky${k}`; }, KEY2);
      await box.locator('#pinvscan').click();
      await valueBecomes(key, KEY2);
      assert.equal(await page.locator('dialog.scan-dialog').count(), 0, 'the scanner closes on a key');
      await box.locator('#pinvname').fill('Bo');
      await box.locator('#pinvgo').click();
      await page.locator('#toast', { hasText: 'Added' }).waitFor();
      await box.locator('#pinvout .pa-send').waitFor();
      const told = await box.locator('#pinvout').innerText();
      assert.match(told, /Bo can log in now\./);
      if (/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(new URL(BASE).hostname)) {
        // The page is open at an address that only works on the node's own machine: nothing to copy
        assert.match(told, /only works on the node’s own machine\.[\s\S]*the node’s address on your network/, 'what to send them, from a loopback address');
        assert.equal(await box.locator('#pinvout [data-copylink]').count(), 0, 'no Copy for an address they can’t use');
      } else {
        assert.match(told, /Open http\S+ and log in with Pubky Ring\./, 'what to send them');
        assert.equal(await box.locator('#pinvout [data-copylink]').count(), 1);
      }
      assert.deepEqual(sent.shift(), { access: 'music', name: 'Bo', key: KEY2 });
      if (phone) {
        await page.waitForTimeout(300);
        assert.equal(await box.locator('details[data-fold="party"][open]').count(), 1, 'what was open stays open after the reload');
        // Turned into the desktop layout (a tablet's width) and back: the folds follow the shell, and what was typed stays
        await box.locator('.way', { hasText: 'Music only' }).click();
        await box.locator('#pinvname').fill('Cy');
        await page.setViewportSize({ width: 768, height: 900 });
        await box.locator('[data-fold]').first().waitFor({ state: 'detached' });
        await box.locator('#pinvname').waitFor();
        assert.equal(await box.locator('#pinvname').inputValue(), 'Cy', 'what was typed stays');
        assert.equal(await box.locator('.way.on').textContent().then((t) => /Music only/.test(t)), true, 'the chosen kind stays');
        await page.setViewportSize({ width, height: 900 });
        await box.locator('[data-fold]').first().waitFor({ state: 'attached' });
        assert.equal(await box.locator('#pinvname').inputValue(), 'Cy');
      }
      let overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 0, `no sideways scroll on People at ${width} px (${overflow})`);

      // S3: who sees what you play reads "Only you"
      // (a phone's bar has no zone button since the simpler phone UI: Now playing's zone label opens Play to)
      const zb = page.locator('#zonebtn');
      if (phone) { await page.click('#np'); await page.locator('#npzone').click(); } else { assert.equal(await zb.isVisible(), true, 'the zone button is there'); await zb.click(); }
      const vis = page.locator('#zpvisible');
      await vis.waitFor();
      assert.match(await vis.textContent(), /Who sees what you play\s*Only you/);
      await page.keyboard.press('Escape');
      if (phone) { await page.keyboard.press('Escape'); await page.locator('#nowplaying').waitFor({ state: 'hidden' }); }

      // S4 and S5: the song page's tag chips take a press on 44 px of height on a phone and a tablet (drawn 32 px), and adding one says it is public
      const reachH = (e) => {
        e.scrollIntoView({ block: 'center', behavior: 'instant' });
        const b = e.getBoundingClientRect(); const cx = b.left + b.width / 2; const cy = b.top + b.height / 2;
        const on = (y) => { const h = document.elementFromPoint(cx, y); return !!h && (h === e || e.contains(h)); };
        const out = (s) => { let d = 0; while (d < 60 && on(cy + s * (d + 0.5))) d += 0.5; return d; };
        return out(-1) + out(1);
      };
      const tagMin = 43.5;
      await page.route(/\/v1\/tags(\?.*)?$/, (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { tags: [{ label: 'chill' }] } }) : r.fallback()));
      await page.goto(`${BASE}/song/lib-1`);
      await page.locator('#htags .ptag.own').first().waitFor();
      // Once Pubky's answer is in (no placeholders) nothing redraws the chips under the measurement
      for (let i = 0; i < 100 && await page.locator('#htags .tag-skel').count(); i++) await page.waitForTimeout(100);
      const h = await page.locator('#htags .ptag.own').first().evaluate((e) => e.getBoundingClientRect().height);
      assert.ok(Math.abs(h - 32) < 0.6, `a tag chip is drawn 32 px high at ${width} (${h})`);
      for (const part of ['.chiplink', '.chipx']) {
        const ph = await page.locator(`#htags .ptag.own ${part}`).first().evaluate(reachH);
        assert.ok(ph >= tagMin, `a tag chip's ${part} takes a press on 44 px of height at ${width} (${ph})`);
      }
      await page.locator('#htags [data-htag-plus]').first().click();
      assert.match(await page.locator('#htags .tag-hint').textContent(), /Tags are public on Pubky/);
      await page.goto(`${BASE}/genres`);
      await page.locator('[data-mytag]').first().waitFor();
      const g = await page.locator('[data-mytag]').first().evaluate(reachH);
      assert.ok(g >= tagMin, `Your Pubky tags take a press on 44 px of height at ${width} (${g})`);
      overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 0, `no sideways scroll on Genres at ${width} px (${overflow})`);
      assert.deepEqual(errors, []);
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
  console.log('people: invite cards, paste and scan, folds on phones, Only you, tag chips to touch, public tags');
})().catch((e) => { console.error(e); process.exit(1); });
