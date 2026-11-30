// A person's page for a Pubky key with no profile (Nexus doesn't know it and their homeserver has
// none: the node answers known: false) said "0 followers · 0 following", the node's zeros, not
// theirs. Now it says "No Pubky profile found." instead; a person with a profile keeps the counts,
// even when they are zero, and an answer without `known` (an older node) keeps them too.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-person-no-profile.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || '/tmp/person-no-profile-shots');
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };

const PK = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const base = { id: PK, avatar: null, you: false, following: false, profile_url: `https://pubky.app/profile/${PK}`, links: [], tags: [], tagged: [], followed_by: false };
// [case, the node's answer, the line under the hero's buttons]
const CASES = [
  ['no profile', { ...base, name: 'o1gg…j7dy', known: false, followers: 0, following_count: 0 }, 'No Pubky profile found.'],
  ['a profile with no followers', { ...base, name: 'Ada', known: true, followers: 0, following_count: 0 }, '0 followers · 0 following'],
  ['a profile with followers', { ...base, name: 'Ada', known: true, followers: 12, following_count: 3 }, '12 followers · 3 following'],
  ['an answer without known', (({ known, ...p }) => p)({ ...base, name: 'Ada', followers: 2, following_count: 1 }), '2 followers · 1 following'],
];
const SIZES = [[1280, {}, '1280'], [768, {}, '768'], [412, { mobile: true }, '412 phone']];

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, opts, name] of SIZES) {
      for (const [what, answer, line] of CASES) {
        const at = `${name} ${what}`;
        const { page, context, state } = await fx.create(browser, w, { ...opts, fixtures: { [`/profiles/${PK}`]: { body: answer }, [`/shared/${PK}/playlists`]: { body: [] } } });
        try {
          await fx.go(page, `/person/${PK}`);
          const hero = await until(() => page.evaluate(() => { const h = document.querySelector('#main .hero.person'); return h && [...h.querySelectorAll('p.muted.small')].map((p) => p.textContent.trim()); }));
          check(!!hero && hero.includes(line), `${at}: says ${JSON.stringify(line)} (${JSON.stringify(hero)})`);
          if (answer.known === false) {
            check(!!hero && !hero.some((t) => /followers|following/.test(t)), `${at}: no follower counts`);
            const follow = await page.evaluate(() => !!document.querySelector('#main #pfollow'));
            check(follow, `${at}: Follow is still there (a key can be followed before it has a profile)`);
            await page.screenshot({ path: path.join(shots, `person-no-profile-${w}.png`) });
          }
          await fx.cleanCopy(page);
          check(!state.errors.length, `${at}: no page errors ${state.errors.join('; ')}`);
        } catch (e) { failed++; console.log(`FAIL ${at}: ${e.message.split('\n')[0]}`); } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} ok, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
