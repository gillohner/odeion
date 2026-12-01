// A one-box Try again is a full 44 px target on a phone, as a failed page's (.notice.retry, app.css).
// The notices of a service that switched itself off (Sources › Bandcamp, SoundCloud, Spotify's
// librespot and Soloist; Qobuz and TIDAL full tracks, also in Settings › My accounts), Comments' failed
// read, and the copy dialog's folder lists / your files' failed lists had the same Try again but were missing the class, so on a phone it was a 40 px button.
//   * Sources › Bandcamp and › SoundCloud with a failed health check: the notice carries .retry, its
//     Try again is >= 44 px tall at 360 and 412 px (a phone shell), and pressing it asks the node to
//     switch the service on again; at 1280 px the button keeps its desktop size (no phone rule);
//   * every notice in the UI parts whose own box holds a Try again button carries .retry or
//     data-failed (a source check, so a notice added later is not missed).
// Real candidate assets on the fixture origin (tools/ui-fixture.js).
//   node tools/ui-phone-health-retry.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs'); const path = require('node:path');
const fx = require('./ui-fixture');
const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'phone-health-retry-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

// The source check: each notice's own markup (a <p> up to its </p>; a <div> up to the end of its
// box, nested .actions included) on one template line
const PARTS = path.join(ROOT, 'crates/pm-web/ui/app');
let notices = 0; // (how many it found: a markup reformat that finds none must not pass)
for (const f of fs.readdirSync(PARTS).filter((n) => n.endsWith('.js')).sort()) {
  const src = fs.readFileSync(path.join(PARTS, f), 'utf8');
  // a Try again kept in a const and put in as ${name} (Comments' `again`) counts too
  const consts = [...src.matchAll(/const (\w+) = ['`][^'`\n]*>Try again<\/button>['`]/g)].map((c) => c[1]);
  const hasRetry = (own) => />Try again<\/button>/.test(own) || consts.some((c) => own.includes('${' + c + '}'));
  src.split('\n').forEach((line, i) => {
    const re = /<(div|p) class="([^"]*\bnotice\b[^"]*)"([^>]*)>/g; let m;
    while ((m = re.exec(line))) {
      const rest = line.slice(re.lastIndex);
      let own;
      if (m[1] === 'p') own = rest.split('</p>')[0];
      else { let depth = 1; let k = 0; const tag = /<div\b|<\/div>/g; let t; while ((t = tag.exec(rest))) { depth += t[0] === '</div>' ? -1 : 1; if (!depth) { k = t.index; break; } } own = depth ? rest : rest.slice(0, k); }
      if (!hasRetry(own)) continue;
      notices++;
      check(/\bretry\b/.test(m[2]) || /data-failed/.test(m[3]), `${f}:${i + 1} a notice with Try again is .retry (class "${m[2]}")`);
    }
  });
}
check(notices >= 13, `the scan found the notices with Try again (${notices}, at least 13)`);

const broke = (name) => ({ ok: false, detail: `${name} changed its pages`, at: 1 });
const SERVICES = [
  { id: 'bandcamp', name: 'Bandcamp', read: '/sources/bandcamp/unofficial', retry: '#bcretry',
    answer: { enabled: false, warning: 'Unofficial: it can stop working at any time.', health: broke('Bandcamp'), signed_in: false, formats: ['flac'], format: 'flac', folder: '/music/Bandcamp' } },
  { id: 'soundcloud', name: 'SoundCloud', read: '/sources/soundcloud/unofficial', retry: '#scretry',
    answer: { enabled: false, warning: 'Unofficial: it can stop working at any time.', health: broke('SoundCloud'), client_from: null, signed_in: false } },
];

(async () => {
  const browser = await chromium.launch();
  for (const width of [360, 412, 1280]) {
    const phone = width < 600; const at = `${width}px`;
    for (const sv of SERVICES) {
      const fixtures = {
        '/sources': { body: SERVICES.map((x) => ({ id: x.id, name: x.name, enabled: true, status: 'ready', description: '' })) },
        [sv.read]: { body: sv.answer },
      };
      const { context, page, state } = await fx.create(browser, width, { fixtures, mobile: phone });
      // (the fixture answers Try again's PUT with the same still-off answer, and records it)
      await fx.go(page, `/sources/${sv.id}`);
      const btn = page.locator(sv.retry);
      check(await btn.waitFor({ timeout: 8000 }).then(() => true, () => false), `${at} ${sv.name}: the switched-off notice has Try again`);
      const got = await page.evaluate((sel) => { const b = document.querySelector(sel); const n = b && b.closest('.notice'); return b && { cls: n ? n.className : '', h: b.getBoundingClientRect().height, shell: document.documentElement.dataset.shell || '' }; }, sv.retry);
      if (got) {
        check(/\bretry\b/.test(got.cls), `${at} ${sv.name}: its notice is .retry ("${got.cls}")`);
        if (phone) check(got.shell === 'phone' && got.h >= 44, `${at} ${sv.name}: Try again is a full target on a phone (${got.h} px, shell ${got.shell})`);
        else check(got.h < 44, `${at} ${sv.name}: Try again keeps the desktop size (${got.h} px)`);
        await page.screenshot({ path: path.join(SHOTS, `${sv.id}-${width}.png`) });
        const puts = () => state.hits.filter((h) => h.m === 'PUT' && h.v === sv.read).length;
        await btn.click();
        const t0 = Date.now(); while (!puts() && Date.now() - t0 < 4000) await new Promise((r) => setTimeout(r, 50));
        check(puts() === 1 && JSON.parse(state.hits.find((h) => h.m === 'PUT' && h.v === sv.read).body || '{}').enabled === true, `${at} ${sv.name}: Try again asks to switch it on again`);
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(overflow <= 0, `${at} ${sv.name}: no horizontal overflow (${overflow})`);
      check(!state.errors.length, `${at} ${sv.name}: no page errors (${state.errors.join('; ')})`);
      await context.close();
    }
  }
  await browser.close();
  console.log(failed ? `${failed} FAIL` : 'all ok');
  process.exit(failed ? 1 : 0);
})();
