// A collection's Delete is in its ⋯ menu everywhere (never beside Play), and prefers-contrast: more
// strengthens muted text (7:1) and outlines in both dark and light themes.
// Real candidate assets on the fixture origin (tools/ui-fixture.js): no node, no network.
//   node tools/ui-collection-delete-and-contrast.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'collection-delete-and-contrast-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

const lum = (r, g, b) => {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a, b) => {
  const [x, y] = [lum(a[0], a[1], a[2]), lum(b[0], b[1], b[2])].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
const over = (c, bg) => (c[3] >= 1 ? c : [0, 1, 2].map((i) => Math.round(c[i] * c[3] + bg[i] * (1 - c[3]))).concat([1]));
const parseRgba = (s) => {
  const m = String(s).match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
  return m ? [+m[1], +m[2], +m[3], m[4] != null ? +m[4] : 1] : null;
};
const readTokens = (page) => page.evaluate(() => {
  const sample = (expr) => {
    const el = document.createElement('span');
    el.style.color = expr;
    el.style.borderColor = expr;
    document.body.appendChild(el);
    const c = getComputedStyle(el).color;
    el.remove();
    return c;
  };
  return {
    bg: sample('var(--bg)'),
    surface: sample('var(--surface)'),
    surface2: sample('var(--surface-2)'),
    surface3: sample('var(--surface-3)'),
    muted: sample('var(--muted)'),
    fg2: sample('var(--fg-2)'),
    line: sample('var(--line)'),
    lineStrong: sample('var(--line-strong)'),
    accent: sample('var(--accent)'),
    onAccent: sample('var(--on-accent)'),
    accentStrong: sample('var(--accent-strong)'),
    bad: sample('var(--bad)'),
  };
});

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Collection Delete lives in ⋯ everywhere (desktop 1280, 1024, 768 and phone 412, 360)
    for (const [w, mobile] of [[1280, false], [1024, false], [768, false], [412, true], [360, true]]) {
      const cols = [fx.summary];
      let delCount = 0;
      const { context, page, state } = await fx.create(browser, w, {
        mobile,
        collections: cols,
        fixtures: {
          '/playlists': { body: cols },
        },
      });
      await page.route('**/v1/playlists/c1', async (r) => {
        if (r.request().method() === 'DELETE') {
          delCount++;
          cols.length = 0;
          return r.fulfill({ json: {} });
        }
        return r.fallback();
      });
      await fx.go(page, '/playlist/c1');
      await page.waitForSelector('#plmore');
      const noBtn = await page.evaluate(() => ({
        count: document.querySelectorAll('#pldel').length,
        overflow: document.documentElement.scrollWidth - innerWidth,
      }));
      check(noBtn.count === 0, `${w}px: no Delete button beside Play`);
      check(noBtn.overflow <= 0, `${w}px: no horizontal overflow on collection (${noBtn.overflow})`);
      await page.click('#plmore');
      await page.waitForSelector('.popover.menu:not([hidden]) .pop-item');
      const items = await page.evaluate(() => [...document.querySelectorAll('.popover.menu:not([hidden]) .pop-item')].map((b) => b.textContent.trim()));
      check(items.includes('Delete collection…') && items[items.length - 1] === 'Delete collection…', `${w}px: Delete collection… is last in ⋯ (${items.join(' · ')})`);
      if (w === 1280 || w === 412) await page.screenshot({ path: path.join(SHOTS, `collection-menu-${w}.png`) });

      await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Delete collection' }).click();
      await page.waitForSelector('dialog.dialog[open] .choice.danger');
      await page.locator('dialog.dialog[open] [data-ci="-1"]').click();
      await page.waitForFunction(() => !document.querySelector('dialog.dialog[open]'));
      check(delCount === 0 && new URL(page.url()).pathname === '/playlist/c1', `${w}px: Cancel deletes nothing`);

      if (w === 1280 || w === 360) {
        await page.click('#plmore');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Delete collection' }).click();
        await page.waitForSelector('dialog.dialog[open] .choice.danger');
        await page.locator('dialog.dialog[open] .choice.danger').click();
        await page.waitForFunction(() => location.pathname === '/playlists', { timeout: 10000 });
        await page.locator('#toast', { hasText: 'Deleted “Music and notes”' }).waitFor({ timeout: 10000 });
        const hist = await page.evaluate(() => ({ depth: history.state?.depth, v: history.state?.v }));
        check(delCount === 1 && hist.depth === 0 && hist.v === 'playlists', `${w}px: Delete in ⋯ deletes the collection once and replaces history (${delCount}, ${JSON.stringify(hist)})`);
      }
      check(!state.errors.length, `${w}px: no page errors (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }

    // 1b. Deleting a collection skips the deleted collection in history so Back does not hit "gone",
    //     and keyboard deletion from Home restores focus onto the Collections heading.
    for (const [label, w, mobile, via, keyboard] of [
      ['1280 via Collections', 1280, false, 'collections', false],
      ['1280 via Home (keyboard)', 1280, false, 'home', true],
      ['360 via Collections', 360, true, 'collections', false],
    ]) {
      const cols = [{ ...fx.summary }];
      const { context, page, state } = await fx.create(browser, w, {
        mobile,
        collections: cols,
        fixtures: {
          '/playlists': { body: cols },
        },
      });
      await page.route('**/v1/playlists/c1', async (r) => {
        if (r.request().method() === 'DELETE') {
          cols.length = 0;
          return r.fulfill({ json: {} });
        }
        return r.fallback();
      });
      await fx.go(page, '/');
      if (via === 'collections') {
        await page.click(mobile ? '[data-bnav="playlists"]' : '.nav-item[data-view="playlists"]');
        await page.waitForFunction(() => location.pathname === '/playlists');
        await page.waitForSelector('[data-pl="c1"]');
        await page.click('[data-pl="c1"]');
      } else {
        await page.waitForSelector('#h-collections [data-pl="c1"]');
        await page.click('#h-collections [data-pl="c1"]');
      }
      await page.waitForSelector('#plmore');
      if (keyboard) {
        await page.locator('#plmore').focus();
        await page.keyboard.press('Enter');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Delete collection' }).focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('dialog.dialog[open] .choice.danger');
        await page.locator('dialog.dialog[open] .choice.danger').focus();
        await page.keyboard.press('Enter');
      } else {
        await page.click('#plmore');
        await page.locator('.popover.menu:not([hidden]) .pop-item', { hasText: 'Delete collection' }).click();
        await page.waitForSelector('dialog.dialog[open] .choice.danger');
        await page.locator('dialog.dialog[open] .choice.danger').click();
      }
      await page.waitForFunction(() => location.pathname === '/playlists', { timeout: 10000 });
      await page.waitForSelector('#main .page-head h2', { timeout: 10000 });
      await page.locator('#toast', { hasText: 'Deleted “Music and notes”' }).waitFor({ timeout: 10000 });
      if (keyboard) {
        const focusOn = await page.evaluate(() => {
          const a = document.activeElement;
          return a && a.matches('#main .page-head h2') ? 'heading' : (a ? a.tagName + (a.id ? '#' + a.id : '') : 'none');
        });
        check(focusOn === 'heading', `${label}: keyboard Delete moves focus to Collections heading (${focusOn})`);
      }
      await page.goBack();
      await page.waitForFunction(() => location.pathname !== '/playlists', { timeout: 5000 }).catch(() => {});
      const afterBack = await page.evaluate(() => ({
        path: location.pathname,
        gone: !!document.querySelector('#main [data-gone]'),
      }));
      check(afterBack.path === '/' && !afterBack.gone, `${label}: Back after Delete skips deleted collection (${JSON.stringify(afterBack)})`);
      check(!state.errors.length, `${label}: no page errors (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }

    // 2. prefers-contrast: more strengthens muted text (>= 7:1) and outlines (>= 4.5:1) in dark and light (system & picked)
    for (const [modeLabel, colorScheme, pickedTheme] of [
      ['dark (system)', 'dark', null],
      ['light (system)', 'light', null],
      ['dark (picked)', 'light', 'dark'],
      ['light (picked)', 'dark', 'light'],
    ]) {
      const { context, page, state } = await fx.create(browser, 1280, {});
      if (pickedTheme) await page.addInitScript((t) => { localStorage.setItem('pm.theme', t); }, pickedTheme);
      const cdp = await context.newCDPSession(page);
      const setMedia = (contrast) => cdp.send('Emulation.setEmulatedMedia', {
        features: [
          { name: 'prefers-color-scheme', value: colorScheme },
          { name: 'prefers-contrast', value: contrast },
        ],
      });
      await setMedia('no-preference');
      await fx.go(page, '/playlist/c1');
      await page.waitForSelector('#plsyncnote');
      const norm = await readTokens(page);

      await setMedia('more');
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const mediaOn = await page.evaluate(() => matchMedia('(prefers-contrast: more)').matches);
      check(mediaOn, `${modeLabel}: prefers-contrast: more media query is active`);
      const more = await readTokens(page);

      const p = (x) => parseRgba(x);
      const bg = p(more.bg); const s1 = p(more.surface); const s2 = p(more.surface2); const s3 = p(more.surface3);
      const mutedS3 = ratio(over(p(more.muted), s3), s3);
      const mutedBg = ratio(over(p(more.muted), bg), bg);
      const normMutedS3 = ratio(over(p(norm.muted), p(norm.surface3)), p(norm.surface3));
      const lineStrongS2 = ratio(over(p(more.lineStrong), s2), s2);
      const normLineStrongS2 = ratio(over(p(norm.lineStrong), p(norm.surface2)), p(norm.surface2));
      const lineBgAlpha = p(more.line)[3];
      const normLineBgAlpha = p(norm.line)[3];
      const accentText = ratio(over(p(more.onAccent), p(more.accent)), p(more.accent));
      const accentStrongS2 = ratio(over(p(more.accentStrong), s2), s2);
      const badS1 = ratio(over(p(more.bad), s1), s1);

      const actualSyncNote = await page.evaluate(() => {
        const el = document.getElementById('plsyncnote');
        return el ? getComputedStyle(el).color : '';
      });

      check(mutedS3 >= 7 && mutedBg >= 7 && mutedS3 > normMutedS3, `${modeLabel}: more contrast raises muted on surface-3 to ${mutedS3.toFixed(2)}:1 (was ${normMutedS3.toFixed(2)}:1)`);
      check(actualSyncNote === more.muted, `${modeLabel}: rendered .muted uses the stronger muted colour (${actualSyncNote} vs ${more.muted})`);
      check(lineStrongS2 >= 4.5 && lineStrongS2 > normLineStrongS2, `${modeLabel}: more contrast raises line-strong on surface-2 to ${lineStrongS2.toFixed(2)}:1 (was ${normLineStrongS2.toFixed(2)}:1)`);
      check(lineBgAlpha > normLineBgAlpha, `${modeLabel}: more contrast strengthens subtle --line border alpha (${lineBgAlpha} > ${normLineBgAlpha})`);
      check(accentText >= 7 && accentStrongS2 >= 7 && badS1 >= 7, `${modeLabel}: accent text (${accentText.toFixed(2)}), accent-strong (${accentStrongS2.toFixed(2)}) and bad (${badS1.toFixed(2)}) reach 7:1`);

      if (!pickedTheme) await page.screenshot({ path: path.join(SHOTS, `more-contrast-${colorScheme}-1280.png`) });
      check(!state.errors.length, `${modeLabel}: no page errors (${state.errors.join(' | ') || 'none'})`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
