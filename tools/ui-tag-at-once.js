// A tag just added is on the page from the tap on and stays (Gil, 2027-01-01: "Tags don't show directly after adding").
// Page, Now playing and the Tag dialog of a TIDAL song whose tags are kept under its MusicBrainz recording, on a node and
// in phone mode, at 412 and 1280 px. The stand-in answers as the node does (tags.rs: one set for the link and the recording):
//   1. Save held: the chip is there at once, yours, not removable yet; Pubky's answer without the tag and a read asked for before
//      the save don't take it away.
//   2. Opened again meanwhile, with tags asked for before the save that answer after it: one chip for one person, settled and
//      removable, with no duplicate or "move" between two addresses of the same song in Tag sheet.
//   3. Removed right after adding: gone, and an answer asked for earlier doesn't bring it back.
//   4. Refused: the chip goes and the page says why.
//   5. Added on the page's TIDAL line in Tag sheet (a node's song page): one chip too.
//   node tools/ui-tag-at-once.js [repo] [shots]
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fs = require('node:fs');
const path = require('node:path');
const fx = require('./ui-fixture');
const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'tag-at-once-shots'));
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { const t0 = Date.now(); for (;;) { const v = await Promise.resolve(fn()).catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(30); } };

const ME = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const REC = 'https://musicbrainz.org/recording/11111111-1111-4111-8111-111111111101';
const LINK = 'https://tidal.com/track/101';
const PHONE = ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'listens', 'songs', 'home'];
const song = { no: 1, title: 'Dawn Song', artist: 'Same Artist', duration_ms: 200000, uri: 'tidal:track:101', page: LINK, id: 'tidal-101', album: 'Dawn Single' };
const plays = { service: 'tidal', kind: 'track', id: 'track:101', label: 'TIDAL', url: LINK, mode: 'full' };
const item = (phone) => ({
  kind: 'song', id: 'tidal-101', uri: LINK, song_uri: phone ? null : REC, link: LINK, target: { uri: LINK }, title: song.title, artist: { name: song.artist },
  album: { id: 'tidal-5101', title: song.album }, source: 'TIDAL', source_id: 'tidal', plays_from: plays, songs: [song],
  also_on: [], open_on: [], connect: [], reading: false, pending: false, albums: [], versions: [], related: [], concerts: [], about: [], section: 'tracks', suggested_tags: [],
});
const queued = { id: 1, uri: song.uri, title: song.title, artist: song.artist, album: song.album, duration_ms: song.duration_ms, page: LINK };
const zone = {
  id: 'kitchen', name: 'Kitchen', kind: 'speaker', output: 'upnp:kitchen', transport: 'paused', volume: 50, muted: false, repeat: 'off', radio: false,
  queue_version: 1, queue_index: 0, now_playing: { item: queued, position_ms: 12000, duration_ms: song.duration_ms }, queue: [queued],
};

(async () => {
  const browser = await chromium.launch();
  try {
    for (const phone of [false, true]) for (const width of [412, 1280]) {
      const where = `${phone ? 'phone mode' : 'node'} ${width}`;
      const tags = new Set(['calm']); // (kept under the recording)
      let put = null; let refuse = false; let stale = false; const late = []; const pubHeld = [];
      const { context, page, state } = await fx.create(browser, width, {
        mobile: width < 600, touch: width < 600, zone: phone ? '' : 'kitchen',
        fixtures: {
          '/info': { body: phone ? { name: 'This phone', mode: 'phone', capabilities: PHONE, offline: false, library: { tracks: 0, albums: 0, artists: 0, files: 0, missing_files: 0 } } : { name: 'Fixture node', offline: false, library: { tracks: 1, albums: 1, artists: 1, files: 1, missing_files: 0 } } },
          '/me': { body: { role: 'owner', key: ME, zones: null } },
          '/pubky': { body: { user: { pubky: ME, name: 'Alice' } } },
          '/item/song/tidal-101': { body: item(phone) },
          ...(phone ? {} : { '/zones': { body: [zone] }, '/zones/kitchen/queue': { body: zone.queue }, '/outputs': { body: [{ id: 'upnp:kitchen', name: 'Kitchen', kind: 'upnp', state: 'ok' }] } }),
        },
      });
      if (!phone) await context.routeWebSocket(/\/v1\/events/, (ws) => {
        ws.onMessage((m) => { let j; try { j = JSON.parse(m); } catch { return; } if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id })); });
        ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: [zone] }));
      });
      const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
      await context.route(/\/v1\/home\/tag/, (r) => json(r, { items: [], tags: [] }));
      await context.route(/\/v1\/discover\/uri/, async (r) => {
        const u = new URL(r.request().url());
        if (pubHeld.on) await new Promise((res) => pubHeld.push(res));
        return json(r, { uri: u.searchParams.get('uri'), indexed: true, tags: [['house', 2]], taggers: 2, faces: {} }); // (never knows yours)
      });
      await context.route(/\/v1\/tags(\/suggestions)?\?|\/v1\/tags$/, async (r) => {
        const u = new URL(r.request().url()); const m = r.request().method();
        if (u.pathname.endsWith('/suggestions')) return json(r, { ranked: [{ label: 'deep', origin: 'mine', count: 3, by: [] }], mine: [], following: [], network: [], suggested: [], genres: [] });
        const rows = [...tags].map((label) => ({ uri: REC, label, created_at: 1, synced: false, pending: false }));
        if (m === 'GET') {
          if (stale) await new Promise((res) => late.push(res)); // (answers with what was there when it was asked)
          return json(r, { uri: u.searchParams.get('uri'), tags: rows });
        }
        const body = m === 'PUT' ? r.request().postDataJSON() : null;
        if (m === 'PUT') {
          if (put) await put.wait;
          if (refuse) return json(r, { error: 'The disk of this phone is full, so the tag was not kept.' }, 507);
          tags.add(body.label);
          return json(r, { uri: REC, label: body.label, tagged: true });
        }
        tags.delete(u.searchParams.get('label'));
        return json(r, { uri: u.searchParams.get('uri'), label: u.searchParams.get('label'), tagged: false });
      });
      // No read on its way and what the last one draws is on screen
      let reading = 0; const isGet = (q) => q.method() === 'GET' && q.url().includes('/v1/');
      page.on('request', (q) => { if (isGet(q)) reading++; });
      for (const e of ['requestfinished', 'requestfailed']) page.on(e, (q) => { if (isGet(q)) reading--; });
      const settled = async () => {
        for (let quiet = 0; quiet < 3;) {
          if (!await until(() => reading <= 0)) throw new Error('timed out: a read never ended');
          await page.evaluate(() => new Promise((res) => { setTimeout(() => requestAnimationFrame(() => setTimeout(res, 50)), 50); }));
          quiet = reading <= 0 ? quiet + 1 : 0;
        }
      };
      // (the save's answer is on the page; the held reads are not)
      const settledBut = () => page.evaluate(() => new Promise((res) => { setTimeout(() => requestAnimationFrame(() => setTimeout(res, 100)), 100); }));
      const toast = () => page.evaluate(() => document.querySelector('#toast.show')?.textContent || '');

      // One place at a time: how its chips read (label, yours, has ×), how a tag is typed there
      const nowPlaying = async () => {
        await page.waitForSelector('.player #np .np-art'); await page.click('.player #np .np-art');
        await page.waitForSelector('#nowplaying:not([hidden])');
        const tab = width < 600 ? '.np-dock [data-npsheet="more"]' : '.np-sheet-tabs [data-npsheet="tags"]';
        await page.waitForSelector(`${tab}, #nppubky`); if (!await page.locator('#nppubky').isVisible()) await page.click(tab);
      };
      const dialog = async () => { await page.click('#imore'); await page.click('[role="menuitem"]:has-text("Tag…")'); await page.waitForSelector('dialog.tagdialog'); };
      const openHeroSheet = async () => {
        await page.locator('#htags .ptag').first().dispatchEvent('contextmenu');
        await page.waitForSelector('dialog.tagsheet[open]');
      };
      const closeHeroSheet = async () => {
        await page.click('#tsheetclose');
        await page.waitForFunction(() => !document.querySelector('dialog.tagsheet[open]'));
      };
      const sheetRowsOf = (l) => page.evaluate((lbl) => [...document.querySelectorAll('dialog.tagsheet .tsheet-row')].filter((r) => {
        const b = r.querySelector('[data-tsheet-open], [data-tsheet-adding]');
        return (b && (b.dataset.tsheetOpen || b.dataset.tsheetAdding)) === lbl;
      }).map((r) => ({
        sec: r.closest('[data-tsheet-sec]')?.dataset.tsheetSec || '',
        del: !!r.querySelector('[data-tsheet-del]'),
        move: !!r.querySelector('[data-tsheet-move]'),
      })), l);
      const places = {
        'song page': {
          open: async () => { await fx.go(page, '/song/tidal-101'); await page.waitForSelector('#htags [data-htag-chip="calm"]'); },
          again: async () => {
            await openHeroSheet();
            await page.click('dialog.tagsheet [data-tsheet-open="calm"]');
            await page.waitForFunction(() => !document.querySelector('#htags'));
            await page.goBack();
          },
          read: () => page.evaluate(() => [...document.querySelectorAll('#htags [data-htag-chip], #htags [data-htag-adding]')].filter((x) => x.getClientRects().length).map((x) => ({
            l: x.dataset.htagChip || x.dataset.htagAdding,
            own: x.classList.contains('own'),
            x: !!x.dataset.htagChip,
            move: false,
          }))),
          type: async (l) => { await page.locator('#htags [data-htag-plus]').first().click(); await page.fill('#htags input[data-htag-add]', l); await page.press('#htags input[data-htag-add]', 'Enter'); },
          off: (l) => page.click(`#htags [data-htag-chip="${l}"]`),
        },
        'Now playing': {
          open: async () => {
            if (phone) { await places['song page'].open(); await page.click('#iplay'); await page.waitForFunction(() => document.querySelector('.player #np')?.innerText.includes('Dawn Song')); } else await fx.go(page, '/');
            await nowPlaying();
            await page.waitForSelector('#nppubky [data-np-tag="calm"]');
            await settled(); // (drawn again once the zone's queue has come)
            await page.waitForSelector('#nppubky [data-np-tag="calm"]');
          },
          again: async () => { await page.evaluate(() => document.querySelector('#npclose').click()); await page.waitForFunction(() => document.querySelector('#nowplaying')?.hidden !== false); await nowPlaying(); },
          read: () => page.evaluate(() => [...document.querySelectorAll('#nppubky [data-np-tag]:not([data-np-sugg]), #nppubky [data-np-adding]')].filter((x) => x.getClientRects().length).map((x) => ({ l: x.dataset.npTag || x.dataset.npAdding, own: x.classList.contains('own'), x: !!x.dataset.npTag }))),
          type: async (l) => { await page.fill('#nptagadd', l); await page.press('#nptagadd', 'Enter'); },
          off: (l) => page.click(`#nppubky [data-np-tag="${l}"]`),
        },
        'Tag dialog': {
          open: async () => { await places['song page'].open(); await dialog(); await page.waitForSelector('dialog.tagdialog [data-tdrm="calm"]'); },
          again: async () => { await page.click('#tdclose'); await page.waitForFunction(() => !document.querySelector('dialog.tagdialog')); await dialog(); },
          read: () => page.evaluate(() => [...document.querySelectorAll('#tdbody [data-tdopen], #tdbody [data-tdadding]')].filter((x) => x.getClientRects().length).map((x) => ({ l: x.dataset.tdopen || x.dataset.tdadding, own: !!x.closest('.ptag.own'), x: !!x.closest('.ptag').querySelector('[data-tdrm]') }))),
          type: async (l) => { await page.fill('#tdinput', l); await page.click('#tdadd'); },
          off: (l) => page.click(`#tdbody [data-tdrm="${l}"]`),
        },
      };
      for (const [name, pl] of Object.entries(places)) {
        const at = `${where}, ${name}`; const shot = (n) => page.screenshot({ path: path.join(SHOTS, `${where}-${name}-${n}.png`.replace(/ /g, '-')) });
        const of = async (l) => (await pl.read()).filter((c) => c.l === l);
        tags.clear(); tags.add('calm'); put = null; refuse = false; stale = false; late.length = 0;
        await pl.open();

        // 1. Held: there at the tap
        put = fx.held(); pubHeld.on = name === 'song page'; stale = true;
        await pl.type('dawn');
        const now = await until(async () => { const c = await of('dawn'); return c.length ? c : null; }, 3000);
        check(now && now.length === 1 && now[0].own && !now[0].x, `${at}: the chip is there while the save is on its way, yours and without × (${JSON.stringify(now)})`);
        await shot('1-saving');
        // (a read asked for before the save comes back without it)
        if (name === 'Now playing') { await page.evaluate(() => window.dispatchEvent(new Event('focus'))); }
        pubHeld.on = false; for (const go of pubHeld.splice(0)) go();
        stale = false; for (const go of late.splice(0)) go();
        await settled(); stale = true;
        check((await of('dawn')).length === 1 && (await of('calm')).length === 1, `${at}: an answer without the tag leaves it there`);

        // 2. Opened again while it is being saved: its tags are asked for before the save and answer after it
        await pl.again();
        check(!!await until(() => late.length), `${at}: opened again, its tags are asked for while the save is on its way`);
        put.go(); put = null;
        await until(() => tags.has('dawn')); await settledBut();
        stale = false; for (const go of late.splice(0)) go();
        const done = await until(async () => { const c = await of('dawn'); return c.length === 1 && c[0].x ? c : null; });
        check(!!done, `${at}: saved: one settled chip (${JSON.stringify(await of('dawn'))})`);
        if (name === 'song page') {
          await openHeroSheet();
          const dawnRows = await sheetRowsOf('dawn');
          const calmRows = await sheetRowsOf('calm');
          check(dawnRows.length === 1 && dawnRows[0].del && !dawnRows[0].move, `${at}: Tag sheet has one row for dawn with Delete and no move (${JSON.stringify(dawnRows)})`);
          check(calmRows.length === 1 && calmRows[0].del && !calmRows[0].move, `${at}: Tag sheet has one row for a recording tag with no move (${JSON.stringify(calmRows)})`);
          await closeHeroSheet();
        }
        const calm = await of('calm');
        check(calm.length === 1 && calm[0].x, `${at}: a tag kept under the recording is one settled chip (${JSON.stringify(calm)})`);
        await shot('2-saved');

        // 3. Off again at once
        if (done) await pl.off('dawn');
        check(await until(async () => !(await of('dawn')).length) && !tags.has('dawn'), `${at}: × right after adding takes it off`);
        await settled();
        check(!(await of('dawn')).length && (await of('calm')).length === 1, `${at}: and it stays off`);

        // 4. Refused
        refuse = true; put = fx.held();
        await pl.type('dusk');
        check(await until(async () => (await of('dusk')).length === 1, 3000), `${at}: a tag that will be refused is there at the tap too`);
        put.go(); put = null;
        check(await until(async () => !(await of('dusk')).length), `${at}: refused: the chip goes`);
        const said = await until(async () => { const s = `${await toast()} ${await page.evaluate(() => document.querySelector('#tdmsg')?.textContent || '')}`; return /was not kept/.test(s) ? s : null; });
        check(!!said, `${at}: and the page says why`);
        check((await of('calm')).length === 1, `${at}: the other tags are as before`);
        await shot('4-refused');

        // 5. Added on the TIDAL line of the page in Tag sheet: this very song's tag, so one chip there too
        if (name !== 'song page' || phone) continue;
        refuse = false;
        await openHeroSheet();
        await page.fill('dialog.tagsheet input[data-tsheet-in="link"]', 'rain');
        await page.press('dialog.tagsheet input[data-tsheet-in="link"]', 'Enter');
        const rainRow = await until(async () => { const rows = await sheetRowsOf('rain'); return rows.length === 1 && rows[0].del ? rows : null; });
        check(!!rainRow && !rainRow[0].move, `${at}: added on the TIDAL line in Tag sheet it is one row with no move (${JSON.stringify(rainRow)})`);
        await closeHeroSheet();
        const rain = await until(async () => { const c = await of('rain'); return c.length === 1 && c[0].x ? c : null; });
        await settled();
        check(!!rain && (await of('rain')).length === 1, `${at}: added on the TIDAL line it is one chip (${JSON.stringify(await of('rain'))})`);
      }
      check(!state.errors.length, `${where}: no page errors (${state.errors.join(' | ')})`);
      await context.close();
    }
  } finally { await browser.close(); }
  console.log(failed ? `${failed} FAILED` : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
