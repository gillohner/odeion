// Smart collection gone/draft/Escape handling and tag route normalization:
//   * /smart/<missing> and #smedit on 404 show a calm gone notice with Back to Collections and no Try again,
//     while 500 keeps Try again;
//   * #smseedq preserves its draft text across redraws while pending seed results still render into the
//     fresh DOM, picking a seed clears #smseedq, and Escape clears #smtagq and #smseedq along with their
//     suggestion lists (restoring Your tags quick-picks on #smtagq);
//   * /tag/Ambient,ambient,%23chill normalizes tag labels to ambient,chill (2 chips, normalized API
//     query, neither ambient nor chill offered again under Also tagged, and clicking a mixed-case co-tag
//     opens normalized /tag/ambient,chill,dub).
// Real candidate assets, isolated responses: node tools/ui-smart-edit-gone-and-tag-norm.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'smart-edit-gone-and-tag-norm-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
let passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (ok) passed++; else failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = (page, fn, arg, ms = 8000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true, () => false);

const BASE_ME = { body: { role: 'owner', key: null, zones: null, can: ['session', 'library', 'owner_music', 'zone_list', 'zone_use', 'own', 'tags', 'bookmarks', 'pubky'] } };
const VIEWPORTS = [
  [1280, { mobile: false, touch: false }, '1280'],
  [768, { mobile: false, touch: true }, '768'],
  [412, { mobile: true, touch: true }, '412'],
  [360, { mobile: true, touch: true }, '360'],
];

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. /smart/zz and #smedit 404 gone notice across desktop, tablet, and phones + 500 keeps Try again
    const S2 = { id: 's2', name: 'Nineties', rules: [{ field: 'year', op: 'between', value: 1990, to: 1999 }], matches: 'all' };
    for (const [w, opts, tag] of VIEWPORTS) {
      const { context, page, state } = await fx.create(browser, w, {
        ...opts,
        fixtures: {
          '/me': BASE_ME,
          '/playlists': { body: [fx.summary] },
          '/smart': { body: [] },
          '/smart/zz/tracks': { status: 404, body: { error: 'no smart collection zz' } },
        },
      });
      await fx.go(page, '/smart/zz');
      const gone = await until(page, () => !!document.querySelector('#main [data-gone]'));
      const info = await page.evaluate(() => {
        const n = document.querySelector('#main .notice');
        const b = document.querySelector('#main [data-back]');
        return {
          gone: !!document.querySelector('#main [data-gone]'),
          text: n ? n.textContent.replace(/\s+/g, ' ').trim() : null,
          role: n ? n.getAttribute('role') : null,
          retry: !!document.querySelector('#main [data-retry]'),
          del: !!document.querySelector('#smdel'),
          back: b ? b.textContent.trim() : null,
          body: document.querySelector('#main')?.innerText || '',
          wide: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      check(gone && info.gone && info.text === 'This smart collection isn’t here any more.', `${tag} smart 404: calm gone notice shown (${JSON.stringify(info.text)})`);
      check(info.role === 'status' && !info.retry && !info.del, `${tag} smart 404: role=status, no Try again, no Delete`);
      check(info.back === 'Collections' && !/no smart collection/.test(info.body), `${tag} smart 404: Back=Collections and raw node error hidden`);
      check(info.wide <= 0, `${tag} smart 404: no overflow (${info.wide})`);
      if (w === 1280 || w === 360) await page.screenshot({ path: path.join(SHOTS, `smart-gone-${w}.png`) });
      await page.click('#main [data-back]');
      const backOk = await until(page, () => location.pathname === '/playlists');
      check(backOk, `${tag} smart 404: Back opens /playlists`);
      check(!state.errors.length, `${tag} smart 404: zero page errors (${state.errors.join('; ') || 'none'})`);
      await context.close();
    }

    {
      for (const [w, opts, at] of [
        [1280, { mobile: false, touch: false }, '1280'],
        [360, { mobile: true, touch: true }, '360'],
        [412, { mobile: true, touch: true }, '412'],
      ]) {
        const editFx = {
          '/me': BASE_ME,
          '/playlists': { body: [fx.summary] },
          '/smart': { body: [S2] },
          '/smart/s2/tracks': { status: 500, body: { error: 'the node is busy' } },
          '/smart/s2': { status: 404, body: { error: 'no smart collection s2' } },
        };
        const { context, page, state } = await fx.create(browser, w, { ...opts, tracks: [fx.track], fixtures: editFx });
        if (w < 600) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });

        // Smart collection opened from Collections: 500 moves focus to Try again; Try again recovers
        await fx.go(page, '/playlists');
        await until(page, () => !!document.querySelector('[data-smart="s2"]'));
        await page.focus('[data-smart="s2"]');
        await page.keyboard.press('Enter');
        const smart500 = await until(page, () => !!document.querySelector('#main [data-failed] [data-retry]'));
        const smart500Focus = await page.evaluate(() => document.activeElement?.matches('#main [data-failed] [data-retry]') || false);
        check(smart500 && smart500Focus, `${at} smart 500 from Collections: moves focus to Try again`);

        editFx['/smart/s2/tracks'] = { body: { playlist: S2, tracks: [fx.track], matched: 1 } };
        await page.click('#main [data-failed] [data-retry]');
        const smartRecovered = await until(page, () => !!document.querySelector('#smedit'));
        check(smartRecovered, `${at} smart 500 retry: opens smart collection`);

        // #smedit 404 moves focus to Back; 500 moves focus to Try again and Try again recovers to editor
        await page.focus('#smedit');
        await page.keyboard.press('Enter');
        const gone = await until(page, () => !!document.querySelector('#main [data-gone]'));
        const goneInfo = await page.evaluate(() => ({
          text: document.querySelector('#main .notice')?.textContent?.replace(/\s+/g, ' ').trim() || null,
          retry: !!document.querySelector('#main [data-retry]'),
          del: !!document.querySelector('#smdel'),
          focusBack: document.activeElement?.matches('#main [data-back]') || false,
        }));
        check(gone && goneInfo.text === 'This smart collection isn’t here any more.' && !goneInfo.retry && !goneInfo.del,
          `${at} smart-edit 404: calm gone notice without Try again/Delete (${JSON.stringify(goneInfo)})`);
        check(goneInfo.focusBack, `${at} smart-edit 404: moves focus to Back button`);

        await fx.go(page, '/smart/s2');
        await until(page, () => !!document.querySelector('#smedit'));
        editFx['/smart/s2'] = { status: 500, body: { error: 'the node is busy' } };
        await page.focus('#smedit');
        await page.keyboard.press('Enter');
        const hasRetry = await until(page, () => !!document.querySelector('#main [data-retry]'));
        const edit500Focus = await page.evaluate(() => ({
          noGone: !document.querySelector('#main [data-gone]'),
          focusRetry: document.activeElement?.matches('#main [data-failed] [data-retry]') || false,
        }));
        check(hasRetry && edit500Focus.noGone, `${at} smart-edit 500: keeps Try again and no data-gone`);
        check(edit500Focus.focusRetry, `${at} smart-edit 500: moves focus to Try again`);

        editFx['/smart/s2'] = { body: S2 };
        await page.click('#main [data-failed] [data-retry]');
        const editRecovered = await until(page, () => !!document.querySelector('#smname'));
        check(editRecovered, `${at} smart-edit 500 retry: recovers into editor`);

        if (w === 1280) {
          await fx.go(page, '/smart/s2');
          await until(page, () => !!document.querySelector('#smedit'));
          editFx['/smart/s2'] = { status: 500, body: { error: 'the node is busy' } };
          await page.click('#smedit');
          await until(page, () => !!document.querySelector('#main [data-retry]'));
          editFx['/smart/s2'] = { status: 404, body: { error: 'no smart collection s2' } };
          await page.focus('#main [data-retry]');
          await page.keyboard.press('Enter');
          const editRetryGone = await until(page, () => !!document.querySelector('#main [data-gone]'));
          const editRetryBack = await page.evaluate(() => !!document.activeElement?.matches('#main [data-back]'));
          check(editRetryGone && editRetryBack, `1280 smart-edit retry 404: focuses Back to Collections (${editRetryBack})`);

          editFx['/smart/s2/tracks'] = { status: 500, body: { error: 'the node is busy' } };
          await fx.go(page, '/smart/s2');
          const pageHasRetry = await until(page, () => !!document.querySelector('#main [data-retry]'));
          editFx['/smart/s2/tracks'] = { status: 404, body: { error: 'no smart collection s2' } };
          await page.focus('#main [data-retry]');
          await page.keyboard.press('Enter');
          const pageRetryGone = await until(page, () => !!document.querySelector('#main [data-gone]'));
          const pageRetryBack = await page.evaluate(() => !!document.activeElement?.matches('#main [data-back]'));
          check(pageHasRetry && pageRetryGone && pageRetryBack, `1280 smart retry 404: focuses Back to Collections (${pageRetryBack})`);

          editFx['/smart/s2/tracks'] = { body: { playlist: S2, tracks: [fx.track], matched: 1 } };
          editFx['/smart/s2/suggestions'] = { body: { items: [{ uri: fx.SONG, title: fx.track.title, artist: fx.track.artist, track_id: fx.track.id, plays_from: 'library' }], has_more: false } };
          editFx['/smart/s2/pin'] = { body: { ok: true } };
          await fx.go(page, '/smart/s2');
          const sgReady = await until(page, () => !!document.querySelector('#smsuggest [data-sgadd="0"]'));
          editFx['/smart/s2/tracks'] = { status: 404, body: { error: 'no smart collection s2' } };
          await page.focus('#smsuggest [data-sgadd="0"]');
          await page.keyboard.press('Enter');
          const inplaceGone = await until(page, () => !!document.querySelector('#main [data-gone]'));
          const inplaceBack = await page.evaluate(() => !!document.activeElement?.matches('#main [data-back]'));
          check(sgReady && inplaceGone && inplaceBack, `1280 smart in-place 404: focuses Back to Collections (${inplaceBack})`);
        }

        check(!state.errors.length, `${at} smart-edit error: zero page errors (${state.errors.join('; ') || 'none'})`);
        await context.close();
      }
    }

    // 1b. Preview match count grammar ("1 song matches" vs "2 songs match") across 360/412 phone and 1280 desktop
    for (const [w, opts, at] of [
      [1280, { mobile: false, touch: false }, '1280'],
      [360, { mobile: true, touch: true }, '360'],
    ]) {
      let previewResp = { matched: 1, unchecked: 1, tracks: [fx.track], items: [{ uri: fx.SONG, title: fx.track.title, track: fx.track }] };
      const { context, page, state } = await fx.create(browser, w, {
        ...opts,
        tracks: [fx.track, fx.track2],
        fixtures: { '/me': BASE_ME, '/playlists': { body: [] }, '/smart': { body: [] } },
      });
      if (w < 600) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      await page.route('**/v1/smart/preview', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(previewResp) }));
      await fx.go(page, '/playlists');
      await until(page, () => !!document.querySelector('#smartnew'));
      await page.click('#smartnew');
      await until(page, () => !!document.querySelector('#smtagq'));
      await page.fill('#smtagq', 'chill');
      await page.keyboard.press('Enter');
      const oneReady = await until(page, () => /matches/.test(document.querySelector('#smcount')?.textContent || '') || /match/.test(document.querySelector('#smcount')?.textContent || ''));
      const oneText = await page.evaluate(() => document.querySelector('#smcount')?.textContent?.trim() || '');
      check(oneReady && oneText === '1 song matches · 1 song left out', `${at} smart-edit preview: 1 match reads "1 song matches · 1 song left out" (got "${oneText}")`);

      previewResp = { matched: 2, unchecked: 0, tracks: [fx.track, fx.track2], items: [{ uri: fx.SONG, title: fx.track.title, track: fx.track }, { uri: fx.SONG2, title: fx.track2.title, track: fx.track2 }] };
      await page.fill('#smtagq', 'ambient');
      await page.keyboard.press('Enter');
      const twoReady = await until(page, () => /^2 songs/.test(document.querySelector('#smcount')?.textContent || ''));
      const twoText = await page.evaluate(() => document.querySelector('#smcount')?.textContent?.trim() || '');
      check(twoReady && twoText === '2 songs match', `${at} smart-edit preview: 2 matches reads "2 songs match" (got "${twoText}")`);
      if (w === 360) await page.screenshot({ path: path.join(SHOTS, 'smart-edit-preview-360.png') });
      check(!state.errors.length, `${at} smart-edit preview: zero page errors`);
      await context.close();
    }

    // 2. #smseedq draft preserved across draw() + Escape clears #smtagq / #smseedq + restores #smtagmine
    {
      const { context, page, state } = await fx.create(browser, 1280, {
        tracks: [fx.track, fx.track2],
        fixtures: {
          '/me': BASE_ME,
          '/playlists': { body: [] },
          '/smart': { body: [] },
          '/tags': { body: { tags: [{ label: 'ambient', count: 3 }, { label: 'chill', count: 2 }] } },
          '/search/tags': { body: { mine: [{ label: 'ambient', count: 3 }], others: ['ambience'] } },
          '/library/search': { body: { artists: [{ id: 11, name: 'Miles Davis' }], albums: [], genres: [], tracks: [] } },
          '/smart/preview': { body: { matched: 1, tracks: [fx.track], items: [{ uri: fx.SONG, title: fx.track.title, track: fx.track }] } },
        },
      });
      await fx.go(page, '/playlists');
      await until(page, () => !!document.querySelector('#smartnew'));
      await page.click('#smartnew');
      await until(page, () => !!document.querySelector('#smtagq') && !!document.querySelector('#smtagmine [data-smtagquick]'));

      // Expand More rules and type a seed query -> wait for suggestions -> Escape clears both
      await page.click('#smmore > summary');
      await page.fill('#smseedq', 'miles');
      const seedHitsShown = await until(page, () => document.querySelectorAll('#smseedhits [data-smseed]').length > 0);
      check(seedHitsShown, '1280 smart-edit: seed suggestions appear for "miles"');
      await page.focus('#smseedq');
      await page.keyboard.press('Escape');
      const afterSeedEsc = await page.evaluate(() => ({
        val: document.querySelector('#smseedq')?.value,
        hits: document.querySelector('#smseedhits')?.innerHTML || '',
        hasForm: !!document.querySelector('#smname'),
      }));
      check(afterSeedEsc.val === '' && afterSeedEsc.hits === '' && afterSeedEsc.hasForm,
        `1280 smart-edit: Escape clears #smseedq and #smseedhits (${JSON.stringify(afterSeedEsc)})`);

      // Completed seed search re-queries #smseedhits after draw() (e.g., toggling Tagged by)
      await page.fill('#smseedq', 'miles');
      const doneSeedHits = await until(page, () => document.querySelectorAll('#smseedhits [data-smseed]').length > 0);
      await page.click('[data-smreach="friends"]');
      const reachFriendsOn = await until(page, () => document.querySelector('[data-smreach="friends"]')?.classList.contains('on'));
      const keptDoneSeed = await page.evaluate(() => document.querySelector('#smseedq')?.value || '');
      const requerySeedHits = await until(page, () => document.querySelectorAll('#smseedhits [data-smseed]').length > 0);
      check(doneSeedHits && reachFriendsOn && keptDoneSeed === 'miles' && requerySeedHits,
        `1280 smart-edit: completed seed search re-queries #smseedhits after draw() (${JSON.stringify({ keptDoneSeed, requerySeedHits })})`);
      await page.focus('#smseedq');
      await page.keyboard.press('Escape');

      // Seed draft survives reach toggle redraw, pending search renders into fresh #smseedhits, and picking a seed clears #smseedq
      await page.fill('#smseedq', 'coltrane');
      await page.click('[data-smreach="all"]');
      const seedAfterDraw = await until(page, () => document.querySelector('[data-smreach="all"]')?.classList.contains('on'));
      const keptSeed = await page.evaluate(() => document.querySelector('#smseedq')?.value || '');
      check(seedAfterDraw && keptSeed === 'coltrane', `1280 smart-edit: #smseedq draft survives draw() (${JSON.stringify(keptSeed)})`);
      const seedHitsAfterDraw = await until(page, () => document.querySelectorAll('#smseedhits [data-smseed]').length > 0);
      check(seedHitsAfterDraw, '1280 smart-edit: pending seed search renders into redrawn #smseedhits');
      await page.click('#smseedhits [data-smseed="0"]');
      const pickedSeed = await until(page, () => !!document.querySelector('#smseeds [data-smseedrm="0"]'));
      const clearedAfterPick = await page.evaluate(() => document.querySelector('#smseedq')?.value || '');
      check(pickedSeed && clearedAfterPick === '', `1280 smart-edit: picking [data-smseed] adds seed chip and clears #smseedq (${JSON.stringify(clearedAfterPick)})`);

      // Tag input suggestions survive draw() and Escape clears input & hits and restores Your tags quick-picks
      await page.fill('#smtagq', 'amb');
      const tagHitsShown = await until(page, () => document.querySelectorAll('#smtaghits [data-smtagpick]').length > 0);
      const mineHidden = await page.evaluate(() => document.querySelectorAll('#smtagmine [data-smtagquick]').length === 0);
      check(tagHitsShown && mineHidden, '1280 smart-edit: typing in #smtagq shows #smtaghits and hides #smtagmine');
      await page.click('[data-smreach="me"]');
      const reachMeOn = await until(page, () => document.querySelector('[data-smreach="me"]')?.classList.contains('on'));
      const requeryTagHits = await until(page, () => document.querySelectorAll('#smtaghits [data-smtagpick]').length > 0);
      check(reachMeOn && requeryTagHits, `1280 smart-edit: completed tag search re-queries #smtaghits after draw() (${requeryTagHits})`);
      await page.focus('#smtagq');
      await page.keyboard.press('Escape');
      const afterTagEsc = await page.evaluate(() => ({
        val: document.querySelector('#smtagq')?.value,
        hits: document.querySelector('#smtaghits')?.innerHTML || '',
        mineCount: document.querySelectorAll('#smtagmine [data-smtagquick]').length,
      }));
      check(afterTagEsc.val === '' && afterTagEsc.hits === '' && afterTagEsc.mineCount === 2,
        `1280 smart-edit: Escape clears #smtagq/#smtaghits and restores #smtagmine (${JSON.stringify(afterTagEsc)})`);
      await page.screenshot({ path: path.join(SHOTS, 'smart-edit-1280.png') });
      check(!state.errors.length, `1280 smart-edit: zero page errors`);
      await context.close();
    }

    // 3. /tag/Ambient,ambient,%23chill normalization + Also tagged exclusion across all 4 viewports
    for (const [w, opts, tag] of VIEWPORTS) {
      const { context, page, state } = await fx.create(browser, w, {
        ...opts,
        fixtures: { '/me': BASE_ME },
      });
      const askedLabels = [];
      await context.route('**/v1/home/tag?*', async (r) => {
        const labels = new URL(r.request().url()).searchParams.get('labels');
        askedLabels.push(labels);
        await r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            items: [{ kind: 'track', title: fx.track.title, artist: fx.track.artist, track_id: fx.track.id, track: fx.track, uri: fx.SONG }],
            tags: [['ambient', 4], ['Ambient', 3], ['CHILL', 2], ['Dub', 5], ['dub', 2], ['#', 1]],
          }),
        }).catch(() => {});
      });
      await fx.go(page, '/tag/Ambient,ambient,%23chill');
      const ready = await until(page, () => document.querySelectorAll('#tagcotags [data-tag-add]').length > 0);
      const tagInfo = await page.evaluate(() => ({
        picked: [...document.querySelectorAll('#tagpicked [data-tag-solo]')].map((b) => b.dataset.tagSolo),
        head: document.querySelector('#main .page-head h2')?.textContent?.replace(/\s+/g, ' ').trim() || '',
        co: [...document.querySelectorAll('#tagcotags [data-tag-add]')].map((b) => b.dataset.tagAdd),
        coText: document.querySelector('#tagcotags [data-tag-add="dub"]')?.textContent?.replace(/\s+/g, ' ').trim() || '',
        wide: document.documentElement.scrollWidth - window.innerWidth,
      }));
      check(ready && askedLabels[0] === 'ambient,chill', `${tag} tag norm: requested labels=ambient,chill (${JSON.stringify(askedLabels)})`);
      check(tagInfo.picked.join(',') === 'ambient,chill' && tagInfo.head.includes('#ambient + #chill'),
        `${tag} tag norm: deduplicated picked chips & heading (${JSON.stringify(tagInfo)})`);
      check(tagInfo.co.join(',') === 'dub' && tagInfo.coText === 'dub5',
        `${tag} tag norm: Also tagged deduplicates Dub/dub, drops empty/#, excludes active (${JSON.stringify(tagInfo)})`);
      check(tagInfo.wide <= 0, `${tag} tag norm: no overflow (${tagInfo.wide})`);
      if (w === 1280 || w === 360) await page.screenshot({ path: path.join(SHOTS, `tag-norm-${w}.png`) });
      if (w === 1280) {
        await page.click('#tagcotags [data-tag-add="dub"]');
        const narrowed = await until(page, () => decodeURIComponent(location.pathname) === '/tag/ambient,chill,dub');
        check(narrowed, '1280 tag norm: clicking co-tag Dub navigates to /tag/ambient,chill,dub');
      }
      check(!state.errors.length, `${tag} tag norm: zero page errors`);
      await context.close();
    }

    // 4. Smart collection editor: blank Year rule doesn't preview/save; Save validates missing tag/rule/seed & network tags before POST
    for (const [w, opts, at] of [
      [1280, { mobile: false, touch: false }, '1280'],
      [360, { mobile: true, touch: true }, '360'],
      [412, { mobile: true, touch: true }, '412'],
    ]) {
      let previews = 0;
      let saves = 0;
      const { context, page, state } = await fx.create(browser, w, {
        ...opts,
        tracks: [fx.track],
        fixtures: { '/me': BASE_ME, '/playlists': { body: [] }, '/smart': { body: [] } },
      });
      if (w < 600) await context.addInitScript(() => { window.pmDesktop = { platform: 'android', version: 'fixture' }; });
      await page.route('**/v1/smart/preview', (r) => {
        previews++;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ matched: 1, tracks: [fx.track], items: [{ uri: fx.SONG, title: fx.track.title, track: fx.track }] }) });
      });
      await page.route('**/v1/smart', (r) => {
        if (r.request().method() === 'POST') {
          saves++;
          return r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'unexpected post' }) });
        }
        return r.fallback();
      });
      await fx.go(page, '/playlists');
      await until(page, () => !!document.querySelector('#smartnew'));
      await page.click('#smartnew');
      await until(page, () => !!document.querySelector('#smname'));

      await page.fill('#smname', 'Empty check');
      await page.click('#smsave');
      const noCrit = await until(page, () => /A smart collection needs at least one tag, rule, or seed/.test(document.querySelector('#toast')?.textContent || ''));
      const noCritFocus = await page.evaluate(() => document.activeElement?.id || '');
      check(noCrit && saves === 0 && noCritFocus === 'smtagq',
        `${at} smart-edit validation (no criteria): refuses without POST, shows collection message, focuses #smtagq (${JSON.stringify({ noCrit, saves, noCritFocus })})`);

      // Open More rules, switch rule to Year with blank From/To: no preview runs and Save focuses the blank rule field
      await page.click('#smmore > summary');
      await page.click('#smadd');
      await until(page, () => !!document.querySelector('[data-smrule="0"] [data-k="field"]'));
      await page.selectOption('[data-smrule="0"] [data-k="field"]', 'year');
      await sleep(450);
      const blankYearMsg = await page.evaluate(() => document.querySelector('#smprev')?.textContent?.trim() || '');
      check(previews === 0 && /Add a tag, rule, or seed/.test(blankYearMsg),
        `${at} smart-edit blank Year rule: does not fire preview (${JSON.stringify({ previews, blankYearMsg })})`);

      await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await page.click('#smsave');
      const blankRuleToast = await until(page, () => /A smart collection needs at least one tag, rule, or seed/.test(document.querySelector('#toast')?.textContent || ''));
      const blankRuleFocus = await page.evaluate(() => document.activeElement?.getAttribute('data-k') || document.activeElement?.id || '');
      check(blankRuleToast && saves === 0 && blankRuleFocus === 'value',
        `${at} smart-edit validation (blank Year rule): refuses without POST and focuses blank rule field (${JSON.stringify({ blankRuleToast, saves, blankRuleFocus })})`);

      // Filled Year rule with network reach and no tags: refuses without POST and focuses #smtagq
      await page.fill('[data-smrule="0"] [data-k="value"]', '2020');
      await page.click('[data-smreach="following"]');
      await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.textContent = ''; });
      await page.click('#smsave');
      const netTagToast = await until(page, () => /Tags from the network need at least one tag/.test(document.querySelector('#toast')?.textContent || ''));
      const netTagFocus = await page.evaluate(() => document.activeElement?.id || '');
      check(netTagToast && saves === 0 && netTagFocus === 'smtagq',
        `${at} smart-edit validation (network reach without tags): refuses without POST and focuses #smtagq (${JSON.stringify({ netTagToast, saves, netTagFocus })})`);

      check(!state.errors.length, `${at} smart-edit validation: zero page errors`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
