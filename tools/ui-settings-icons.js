// Settings' list tells its rows apart by their icons. Two pairs drew alike: the "settings" icon
// (Settings in the sidebar and the account menu, Service apps, Edit Home, DSP) was a small circle
// with eight rays, nearly the same drawing as Display's sun three rows up, and Playback quality
// used Zones' speaker, the icon of Zones and outputs and of the Zones tab. Now the settings icon is
// a cog with teeth and Playback quality has its own sound-bars icon (i-wave). My accounts and People
// & access, a few rows apart in the one list, both had the one-person icon (Artists' and the account
// button's); People & access, everyone who uses the node, now has a two-person icon (i-people).
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-settings-icons.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/settings-icons-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };

// Rows that may share an icon because they are about the same thing: your Home and everyone's,
// the phone's own output and the node's outputs
const SAME_SUBJECT = [['home', 'nodehome'], ['dac', 'playback']];
const related = (a, b) => SAME_SUBJECT.some(([x, y]) => (a === x && b === y) || (a === y && b === x));

// How much two sprite symbols cover the same pixels when drawn at 96 px (overlap / union of
// their inked pixels). The old settings icon and the sun: 0.49; the cog and the sun: 0.24. Only
// for the pairs this is about: two icons in a ring (Discover's compass, About's i) share the ring's
// pixels (0.51) and still read apart, so it is no measure for every pair of rows.
const overlap = (page, a, b) => page.evaluate(async ([a, b]) => {
  const mask = async (id) => {
    const s = document.getElementById(id); if (!s) return null;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${s.getAttribute('viewBox')}" width="96" height="96" style="color:#000">${s.innerHTML}</svg>`;
    const img = new Image(); img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg); await img.decode();
    const c = document.createElement('canvas'); c.width = c.height = 96; const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, 96, 96).data; const m = []; for (let k = 3; k < d.length; k += 4) m.push(d[k] > 100); return m;
  };
  const x = await mask(a); const y = await mask(b); if (!x || !y) return null;
  let i = 0; let u = 0; x.forEach((v, k) => { if (v && y[k]) i++; if (v || y[k]) u++; });
  return u ? +(i / u).toFixed(3) : null;
}, [a, b]);

// Each Settings tab: its id, name and the sprite symbol its icon uses (and whether that symbol exists)
const tabs = (page) => page.evaluate(() => [...document.querySelectorAll('.set-tab[data-stab]')].map((t) => {
  const use = t.querySelector('svg.ic:not(.chev) use'); const href = use ? use.getAttribute('href') : null;
  return { id: t.dataset.stab, name: t.textContent.trim(), icon: href, drawn: !!(href && document.querySelector(`symbol${href}`)) };
}));

const SIZES = [[360, false], [412, false], [360, true], [1280, false]];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, android] of SIZES) {
      const at = `${android ? 'android' : 'browser'}-${w}`;
      const { page, context, state } = await fx.create(browser, w, { mobile: w < 600 });
      if (android) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      try {
        await fx.go(page, '/settings');
        await page.waitForSelector('.set-tab[data-stab="quality"]', { state: 'attached' });
        const list = await tabs(page);
        const by = Object.fromEntries(list.map((t) => [t.id, t]));
        check(list.length >= 12 && list.every((t) => t.drawn), `${at}: every Settings row has an icon in the sprite (${list.filter((t) => !t.drawn).map((t) => t.name).join(', ') || list.length + ' rows'})`);
        check(by.quality && by.playback && by.quality.icon !== by.playback.icon, `${at}: Playback quality's icon is not Zones and outputs' (${by.quality?.icon} | ${by.playback?.icon})`);
        check(by.quality && by.quality.icon === '#i-wave', `${at}: Playback quality has the sound-bars icon (${by.quality?.icon})`);
        check(by.apps && by.appearance && by.apps.icon === '#i-settings' && by.appearance.icon === '#i-sun', `${at}: Service apps keeps the settings icon, Display the sun (${by.apps?.icon} | ${by.appearance?.icon})`);
        check(by.people && by.people.icon === '#i-people', `${at}: People & access has the two-person icon (${by.people?.icon})`);
        check(by.accounts && by.accounts.icon === '#i-artist', `${at}: My accounts keeps the one-person icon, as the account button (${by.accounts?.icon})`);
        const twins = [];
        for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) if (list[i].icon === list[j].icon && !related(list[i].id, list[j].id)) twins.push(`${list[i].name} = ${list[j].name}`);
        check(!twins.length, `${at}: no two unrelated Settings rows share an icon (${twins.join('; ') || 'none'})`);
        check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at}: no sideways overflow`);
        if (w < 600 && !android) {
          const quality = page.locator('.set-tab[data-stab="quality"]'); await quality.scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(shots, `settings-${at}.png`) });
        }
        // The cog is the same icon on the other places that mean settings
        if (w === 1280) {
          const side = await page.evaluate(() => document.querySelector('.nav-item[data-view="settings"] use')?.getAttribute('href'));
          check(side === '#i-settings', `${at}: the sidebar's Settings uses the settings icon (${side})`);
        }
        await fx.go(page, '/');
        await page.waitForSelector('#hedit', { state: 'attached' });
        const edit = await page.evaluate(() => document.querySelector('#hedit use')?.getAttribute('href'));
        check(edit === '#i-settings', `${at}: Home's Edit Home uses the settings icon (${edit})`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ')})`);
      } finally { await context.close(); }
    }
    // The two pictures that were alike, measured once: the cog against the sun, the sound bars
    // against the speaker (Zones) and the volume icon
    {
      const { page, context } = await fx.create(browser, 360, { mobile: true });
      try {
        await fx.go(page, '/settings');
        await page.waitForSelector('symbol#i-sun', { state: 'attached' });
        for (const [a, b, max] of [['i-settings', 'i-sun', 0.3], ['i-wave', 'i-zone', 0.3], ['i-wave', 'i-volume', 0.4], ['i-people', 'i-artist', 0.4]]) {
          const o = await overlap(page, a, b);
          check(o != null && o < max, `${a} and ${b} draw different pictures (overlap ${o}, under ${max})`);
        }
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
