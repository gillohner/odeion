// A person's page leaves out the sections with nothing in them: someone who shares and tags nothing
// on Pubky yet gets one line, "Nothing shared or tagged on Pubky yet.", not three headings each over
// its own "none". A section with something in it, an error or a Try again stays; a key with no
// profile says so in the hero only; tags that come in later (Try again on "Could not check whether
// you follow them") bring their sections back and take the one line away. On your own page the headings
// speak to you: "Collections you share", "Tags you use", not "they share", "they use". For a listener that is
// the page of their own key, not the node owner's (`you` in the node's answer means its owner). No heading
// carries a "public on Pubky" note: the whole page is on Pubky.
// Real candidate assets, isolated API fixtures; no node or external network required.
//   node tools/ui-person-empty-sections.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const shots = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '/tmp', 'person-empty-sections-shots'));
fs.mkdirSync(shots, { recursive: true });

let failed = 0; let passed = 0;
const check = (ok, what) => { if (ok) { passed++; console.log(`ok   ${what}`); } else { failed++; console.log(`FAIL ${what}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(40); } };

const PK = 'o1gg96ewuojmopcjbz8895478wdtxtzzber7aezq6ror5a91j7dy';
const SH = '0035WKVKQDHSM';
const NOTHING = 'Nothing shared or tagged on Pubky yet.';
const base = { id: PK, name: 'Ada', avatar: null, you: false, following: false, follow_known: true, known: true, followers: 3, following_count: 2, profile_url: `https://pubky.app/profile/${PK}`, links: [], tags: [], tagged: [], followed_by: false };
const withTags = { tags: [['ambient', 4]], tagged: [{ kind: 'song', title: 'Dawn Chorus', subtitle: 'Ada', id: 'lib-1', track_id: 1 }] };
const oneShared = [{ id: SH, name: 'Night Tapes', items: 2, tracks_only: true, link: `pubky://${PK}/pub/social/v1/posts/${SH}` }];
// [case, profile answer, shared answer, what is seen: the one line, and which sections show]
const CASES = [
  ['nothing at all', base, { body: [] }, { line: true, shared: false, tags: false, tagged: false }],
  ['no profile', { ...base, name: 'o1gg…j7dy', known: false, followers: 0, following_count: 0 }, { body: [] }, { line: false, shared: false, tags: false, tagged: false }],
  ['collections, no tags', base, { body: oneShared }, { line: false, shared: true, tags: false, tagged: false, heads: ['Collections they share'] }],
  ['tags, no collections', { ...base, ...withTags }, { body: [] }, { line: false, shared: false, tags: true, tagged: true, heads: ['Tags they use', 'Recently tagged'] }],
  ['your own page', { ...base, ...withTags, you: true }, { body: oneShared }, { line: false, shared: true, tags: true, tagged: true, heads: ['Collections you share', 'Tags you use', 'Recently tagged'] }],
  ['your own page, Pubky did not answer for tags', { ...base, you: true, tagged_error: 'Pinakes did not answer' }, { body: [] }, { line: false, shared: false, tags: true, tagged: true, retry: '#ptagretry', heads: ['Tags you use', 'Recently tagged'], tagsLine: 'Could not load your tags from Pubky.' }],
  ['their homeserver did not answer', base, { status: 502, body: { error: 'Their homeserver did not answer.' } }, { line: false, shared: true, tags: false, tagged: false, retry: '#pshretry' }],
  ['Pubky did not answer for tags', { ...base, tagged_error: 'Pinakes did not answer' }, { body: [] }, { line: false, shared: false, tags: true, tagged: true, retry: '#ptagretry', heads: ['Tags they use', 'Recently tagged'], tagsLine: 'Could not load their tags from Pubky.' }],
];
// A listener's pages: the node's answer calls its owner `you`, also to them
const OWNER = 'pxnu33x7jtpx9ar1ytsi4yxbp6a5o36gwhffs8zoxmbuptici1jy';
const listener = (key) => ({ '/me': { body: { role: 'listener', key, zones: [], can: ['session', 'library', 'tags', 'bookmarks'] } } });
const YOU = ['Collections you share', 'Tags you use', 'Recently tagged']; const THEY = ['Collections they share', 'Tags they use', 'Recently tagged'];
const ALL = { line: false, shared: true, tags: true, tagged: true };
CASES.push(
  ['your own page, as the owner', { ...base, ...withTags, you: true }, { body: oneShared }, { ...ALL, heads: YOU, eyebrow: 'Person on Pubky · you' }],
  ['someone else, as the owner', { ...base, ...withTags, followed_by: true }, { body: oneShared }, { ...ALL, heads: THEY, eyebrow: 'Person on Pubky · follows you' }],
  ['your own page, as a listener', { ...base, ...withTags, followed_by: true }, { body: oneShared }, { ...ALL, heads: YOU, eyebrow: 'Person on Pubky · you' }, listener(PK)],
  ['the node owner\'s page, as a listener', { ...base, ...withTags, you: true }, { body: oneShared }, { ...ALL, heads: THEY, eyebrow: 'Person on Pubky' }, listener(OWNER)],
);
const SIZES = [[1280, {}, '1280'], [768, {}, '768'], [412, { mobile: true }, '412 phone']];

const seen = (page) => page.evaluate(() => {
  const vis = (sel) => { const e = document.querySelector(sel); return !!e && !e.hidden && e.getClientRects().length > 0; };
  const line = document.querySelector('#pnothing');
  const heads = [...document.querySelectorAll('#main .section-head h3')].filter((h) => h.getClientRects().length > 0).map((h) => h.textContent.trim());
  const nones = [...document.querySelectorAll('#main p.muted.small')].filter((p) => p.getClientRects().length > 0).map((p) => p.textContent.trim())
    .filter((t) => /^(No shared collections\.|No music tags from (?:them|you) on Pubky yet\.|Nothing tagged on Pubky yet\.)$/.test(t));
  const tagsLine = document.querySelector('#ptags p.muted.small');
  const headNotes = [...document.querySelectorAll('#main .section-head > :not(h3):not(button)')].filter((e) => e.getClientRects().length > 0).map((e) => e.textContent.trim()).filter((t) => /pubky/i.test(t));
  const eyebrow = document.querySelector('#main .hero.person .eyebrow')?.textContent.trim() ?? null;
  return { eyebrow, line: line && line.getClientRects().length > 0 ? line.textContent.trim() : null, shared: vis('#pshared'), tags: vis('#ptags'), tagged: vis('#ptaggedSec'), heads, nones, headNotes, tagsLine: tagsLine ? tagsLine.textContent.trim() : null, ov: document.documentElement.scrollWidth - innerWidth };
});

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [w, opts, name] of SIZES) {
      for (const [what, answer, shared, want, who = {}] of CASES) {
        const at = `${name} ${what}`;
        const { page, context, state } = await fx.create(browser, w, { ...opts, fixtures: { ...who, [`/profiles/${PK}`]: { body: answer }, [`/shared/${PK}/playlists`]: shared } });
        try {
          await fx.go(page, `/person/${PK}`);
          const drawn = await until(() => page.evaluate(() => !!document.querySelector('#main .hero.person') && !!document.querySelector('#pshared')));
          check(!!drawn, `${at}: the page is drawn`);
          await sleep(150);
          const s = await seen(page);
          check(want.line ? s.line === NOTHING : s.line === null, `${at}: ${want.line ? `one line "${NOTHING}"` : 'no "nothing" line'} (${JSON.stringify(s.line)})`);
          check(s.shared === want.shared && s.tags === want.tags && s.tagged === want.tagged, `${at}: sections shown: collections ${want.shared}, tags ${want.tags}, tagged ${want.tagged} (${s.shared}, ${s.tags}, ${s.tagged}; headings ${JSON.stringify(s.heads)})`);
          check(!s.nones.length, `${at}: no heading stands over a "none" line (${JSON.stringify(s.nones)})`);
          if (want.heads) check(JSON.stringify(s.heads) === JSON.stringify(want.heads), `${at}: the headings are ${JSON.stringify(want.heads)} (${JSON.stringify(s.heads)})`);
          if (want.tags) check(!s.headNotes.length, `${at}: no "public on Pubky" note by a heading, the page is all Pubky (${JSON.stringify(s.headNotes)})`);
          if (want.tagsLine) check(s.tagsLine === want.tagsLine, `${at}: the tags section says "${want.tagsLine}" (${JSON.stringify(s.tagsLine)})`);
          if (want.eyebrow) check(s.eyebrow === want.eyebrow, `${at}: the line over the name is "${want.eyebrow}" (${JSON.stringify(s.eyebrow)})`);
          if (want.retry) check(await page.locator(want.retry).isVisible(), `${at}: its Try again is there (${want.retry})`);
          if (want.line && !want.tags) check(!s.heads.length, `${at}: no section headings at all (${JSON.stringify(s.heads)})`);
          check(s.ov <= 0, `${at}: no sideways scroll (${s.ov})`);
          if (what === 'nothing at all' || what === 'collections, no tags' || what === 'your own page') await page.screenshot({ path: path.join(shots, `${name.replace(/ /g, '-')}-${what.replace(/[^a-z]+/gi, '-')}.png`) });
          check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }

      // Tags that come in later bring their sections back: the follow check failed (follow_known: false),
      // its Try again reads the profile again, now with tags
      {
        const at = `${name} tags arrive on Try again`;
        let reads = 0;
        const { page, context, state } = await fx.create(browser, w, { ...opts, fixtures: { [`/shared/${PK}/playlists`]: { body: [] } } });
        try {
          await page.route(`**/v1/profiles/${PK}`, (r) => { reads++; const body = reads === 1 ? { ...base, follow_known: false } : { ...base, ...withTags }; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }); });
          await fx.go(page, `/person/${PK}`);
          const retry = await until(() => page.evaluate(() => !!document.querySelector('#pfollowRetry')));
          check(!!retry, `${at}: "Could not check whether you follow them" has Try again`);
          const s0 = await seen(page);
          check(s0.line === NOTHING && !s0.tags && !s0.tagged, `${at}: before, one line and no tag sections (${JSON.stringify(s0)})`);
          await page.click('#pfollowRetry');
          const s1 = await until(async () => { const v = await seen(page); return v.tags && v.tagged ? v : null; });
          check(!!s1 && s1.line === null && s1.tags && s1.tagged && !s1.shared, `${at}: after, the tag sections show and the one line is gone (${JSON.stringify(s1)})`);
          check(await page.locator('#ptaggedSec [data-srow]').count() === 1 && await page.locator('#ptags [data-ptag="ambient"]').isVisible(), `${at}: the tag and the tagged song are on the page`);
          check(!state.errors.length, `${at}: no page errors (${state.errors.join(' | ')})`);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
