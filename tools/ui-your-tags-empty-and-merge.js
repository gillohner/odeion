// Empty Your tags (/tags) guidance + one-click way on (Open Songs / Add music, updating when
// songs arrive), hidden duplicate empty state when disconnected, Merge… disabled title, and
// role="status" on filter empty state.
//   node tools/ui-your-tags-empty-and-merge.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'your-tags-empty-merge-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Desktop (1280px, 768px) & responsive Phone (360px): empty Your tags with songs in library
    for (const [width, phone] of [[1280, false], [768, false], [360, true]]) {
      const at = `${width}px`;
      const { context, page, state } = await fx.create(browser, width, {
        role: 'owner',
        mobile: phone,
        tracks: [fx.track],
        fixtures: {
          '/tags': { body: { tags: [], homeserver: { connected: true, lost: false, pending: 0, stale: false } } },
        },
      });
      try {
        await fx.go(page, '/tags');
        await page.waitForSelector('#yourtags .empty', { timeout: 5000 });
        const emptyInfo = await page.evaluate(() => {
          const box = document.querySelector('#yourtags .empty');
          const btn = box?.querySelector('.btn');
          return {
            text: box?.textContent?.trim() || '',
            btnText: btn?.textContent?.trim() || null,
            btnAction: btn?.dataset?.emptyAction || null,
            dataSongs: box?.dataset?.songs || null,
            docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            btnHeight: btn ? btn.getBoundingClientRect().height : 0,
          };
        });
        check(!/Tap any song/i.test(emptyInfo.text) && /Use ⋯ › Tag… on a song, album or artist, or \+ Tag… on a collection page\./.test(emptyInfo.text), `${at}: empty Your tags uses accurate guidance (${emptyInfo.text})`);
        check(!emptyInfo.docOverflow, `${at}: empty Your tags has no horizontal overflow`);
        check(emptyInfo.btnText === 'Open Songs' && emptyInfo.btnAction === 'tracks' && emptyInfo.dataSongs === 'true', `${at}: empty Your tags shows Open Songs (${JSON.stringify(emptyInfo)})`);
        if (phone) check(emptyInfo.btnHeight >= 44, `${at}: phone Open Songs button is >= 44 px (${emptyInfo.btnHeight})`);
        await page.screenshot({ path: path.join(SHOTS, `your-tags-empty-songs-${width}.png`) });
        await page.click('#yourtags .empty .btn');
        const wentTracks = await page.waitForFunction(() => location.pathname === '/tracks', null, { timeout: 5000 }).then(() => true, () => false);
        check(wentTracks, `${at}: clicking Open Songs navigates straight to /tracks`);
        check(!state.errors.length, `${at}: no page errors (${state.errors.join('; ') || 'none'})`);
      } finally {
        await context.close();
      }
    }

    // 2. Desktop (1280px): empty library shows Add music and updates in place to Open Songs on library_changed
    {
      let trackCount = 0;
      let socket = null;
      const { context, page, state } = await fx.create(browser, 1280, {
        role: 'owner',
        tracks: [],
        fixtures: {
          '/tags': { body: { tags: [], homeserver: { connected: true, lost: false, pending: 0, stale: false } } },
        },
      });
      try {
        await page.routeWebSocket(/\/v1\/events/, (ws) => {
          socket = ws;
          ws.onMessage((m) => {
            let j; try { j = JSON.parse(m); } catch { return; }
            if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id }));
          });
          ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [] }));
        });
        await page.route(/\/v1\/info(\?|$)/, (r) => r.fulfill({
          json: { name: 'Fixture node', offline: false, library: { tracks: trackCount, albums: 1, artists: 1, files: trackCount, missing_files: 0 } },
        }));
        await fx.go(page, '/tags');
        await page.waitForSelector('#yourtags .empty .btn', { timeout: 5000 });
        for (let i = 0; i < 50 && !socket; i++) await new Promise((r) => setTimeout(r, 100));
        check(!!socket, 'empty library Your tags connected to /v1/events');
        const init = await page.evaluate(() => {
          const box = document.querySelector('#yourtags .empty');
          const btn = box?.querySelector('.btn');
          return { label: btn?.textContent?.trim(), action: btn?.dataset?.emptyAction, songs: box?.dataset?.songs };
        });
        check(init.label === 'Add music' && init.action === 'add-music' && init.songs === 'false', `empty library Your tags shows Add music (${JSON.stringify(init)})`);
        await page.focus('#yourtags .empty .btn');
        trackCount = 2;
        socket.send(JSON.stringify({ type: 'library_changed' }));
        const updated = await page.waitForFunction(() => document.querySelector('#yourtags .empty .btn')?.textContent?.trim() === 'Open Songs', null, { timeout: 5000 }).then(() => true, () => false);
        const after = await page.evaluate(() => ({
          songs: document.querySelector('#yourtags .empty')?.dataset?.songs || null,
          focused: !!document.activeElement?.matches('#yourtags .empty .btn'),
        }));
        check(updated && after.songs === 'true' && after.focused, `library_changed updates Your tags to Open Songs and keeps focus (${JSON.stringify(after)})`);
        check(!state.errors.length, `empty library Your tags: no page errors (${state.errors.join('; ') || 'none'})`);
      } finally {
        await context.close();
      }
    }

    // 3. Disconnected homeserver: #hsnote is shown without duplicate .empty card
    {
      const { context, page, state } = await fx.create(browser, 1280, {
        role: 'listener',
        tracks: [fx.track],
        fixtures: {
          '/me': { body: { role: 'listener', key: 'b'.repeat(52), zones: null } },
          '/tags': { body: { tags: [], homeserver: { connected: false, lost: false, pending: 0, stale: false } } },
        },
      });
      try {
        await fx.go(page, '/tags');
        await page.waitForSelector('#hsnote [data-hsconnect]', { timeout: 5000 });
        const dis = await page.evaluate(() => {
          const list = document.querySelector('#yourtags');
          return {
            hasNote: !!document.querySelector('#hsnote [data-hsconnect]'),
            emptyCount: document.querySelectorAll('#yourtags .empty').length,
            listHidden: !!list?.hidden,
            listHeight: list ? list.getBoundingClientRect().height : -1,
          };
        });
        check(dis.hasNote && dis.emptyCount === 0 && dis.listHidden && dis.listHeight === 0, `disconnected Your tags hides #yourtags and duplicate empty state under #hsnote (${JSON.stringify(dis)})`);
        await page.screenshot({ path: path.join(SHOTS, 'your-tags-disconnected-1280.png') });
        check(!state.errors.length, `disconnected Your tags: no page errors (${state.errors.join('; ') || 'none'})`);
      } finally {
        await context.close();
      }
    }

    // 4. Merge… disabled tooltip & filter empty role="status"
    {
      const manyTags = ['ambient', 'chill', 'deep', 'dub', 'house', 'techno', 'trance'].map((label, k) => ({
        id: `t${k}`,
        uri: `https://musicbrainz.org/recording/11111111-1111-4111-8111-00000000000${k}`,
        label,
        created_at: 10 + k,
      }));
      const { context, page, state } = await fx.create(browser, 1280, {
        role: 'owner',
        tracks: [fx.track],
        fixtures: {
          '/tags': { body: { tags: manyTags, homeserver: { connected: true, lost: false, pending: 0, stale: false } } },
        },
      });
      try {
        await fx.go(page, '/tags');
        await page.waitForSelector('#ytmerge', { timeout: 5000 });
        const beforeMerge = await page.evaluate(() => {
          const m = document.querySelector('#ytmerge');
          return { disabled: m?.disabled, title: m?.title || '' };
        });
        check(beforeMerge.disabled && /Select at least 2 tags to merge/.test(beforeMerge.title), `disabled Merge… explains why via title (${JSON.stringify(beforeMerge)})`);
        await page.locator('[data-ytpick="ambient"]').check();
        await page.locator('[data-ytpick="chill"]').check();
        const enabledMerge = await page.evaluate(() => {
          const m = document.querySelector('#ytmerge');
          return { disabled: m?.disabled, text: m?.textContent?.trim(), title: m?.title || '' };
        });
        check(!enabledMerge.disabled && enabledMerge.text === 'Merge 2 tags…' && enabledMerge.title === '', `enabled Merge… clears disabled title (${JSON.stringify(enabledMerge)})`);

        await page.fill('#filter', 'zzzz');
        const noMatch = await page.evaluate(() => {
          const p = document.querySelector('#yourtags p');
          return { text: p?.textContent?.trim(), role: p?.getAttribute('role') };
        });
        check(noMatch.text === 'No matching tags.' && noMatch.role === 'status', `filter empty line carries role="status" (${JSON.stringify(noMatch)})`);
        await page.screenshot({ path: path.join(SHOTS, 'your-tags-merge-filter-1280.png') });
        check(!state.errors.length, `merge/filter Your tags: no page errors (${state.errors.join('; ') || 'none'})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(failed ? `${failed} checks failed` : 'All your-tags empty & merge checks passed');
  process.exit(failed ? 1 : 0);
})();
