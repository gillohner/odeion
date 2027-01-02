// Podcasts PR 1 (desktop 1280 px & phone 390 px):
// - No new main menu entry; Library > Podcasts tab exists on phone mode, node owner, and listener.
// - Show page (/podcast/<id>) opens in-app from Search (scoped + Pubky feed card), Discover row, and
//   Item page feed links, showing cover, description, Subscribe/Subscribed toggle, episode duration,
//   date, Played pill, Resume button, and Play from start.
// - Now playing for an episode shows -15 s, +30 s, and playback speed (0.8x..2x) on browser audio
//   (speed hidden on node zones / native player; resets to 1x for music), persists progress across
//   seek/pause/stop/reload, and passes position_ms when loading a node zone.
//   NODE_PATH=/tmp/pw/node_modules node tools/ui-podcasts.js [repo] [shots]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));
const fx = require('./ui-fixture');

const SHOTS = path.resolve(process.argv[3] || path.join(process.env.TMPDIR || '.', 'podcasts-shots'));
fs.mkdirSync(SHOTS, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out waiting for: ${what}`);
    await sleep(40);
  }
};

// Valid 120 s silent PCM WAV (8 kHz mono 8-bit -> ~960 KB) so Chromium <audio> seeks/plays for real.
function wavBuffer(seconds = 120, rate = 8000) {
  const dataLen = seconds * rate;
  const buf = Buffer.alloc(44 + dataLen, 0x80);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  return buf;
}

const WAV = wavBuffer(120, 8000);
const SHOW_FEED = 'https://podcast.example/analog-hours.xml';
const SHOW_ID = 'feed:' + Buffer.from(SHOW_FEED).toString('base64url');
const EP1_ID = 'ep-analog-1';
const EP2_ID = 'ep-analog-2';
const IMG_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><rect width="160" height="160" fill="#2d4c3b"/><circle cx="80" cy="80" r="46" fill="#9bd3ae"/><circle cx="80" cy="80" r="14" fill="#2d4c3b"/></svg>';
const IMG = '/v1/pod-cover.svg';

const OWNER_CAPS = ['artwork', 'session', 'library', 'zone_list', 'zone_use', 'own', 'own_play', 'own_sign_in_state', 'own_sign_in', 'owner_music', 'podcasts', 'radio', 'search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'home'];
const LISTENER_CAPS = ['artwork', 'session', 'library', 'zone_list', 'zone_use', 'own', 'own_play', 'own_sign_in_state', 'own_sign_in'];
const PHONE_CAPS = ['search', 'items', 'sources', 'bookmarks', 'collections', 'tags', 'home', 'service-downloads', 'songs', 'lyrics', 'offline', 'play', 'radio', 'podcasts'];

function makeSources(enabled = true) {
  return [
    { id: 'library', name: 'Your library', enabled: true, healthy: true, features: ['search', 'play'], status: 'ready' },
    { id: 'podcasts', name: 'Podcasts', enabled, healthy: enabled, features: ['search', 'play'], downloadable: true, status: enabled ? 'ready' : 'turned off' },
    { id: 'radio', name: 'Internet radio', enabled: true, healthy: true, features: ['search', 'play'], status: 'ready' },
  ];
}

async function setupPodcastRoutes(context, stateObj, opts = {}) {
  const { phone = false, listener = false } = opts;
  const epUrl = (epId) => (phone ? `podcasts:track:${epId}` : `${fx.ORIGIN}/audio/${epId}.wav`);
  const lastProgSeq = new Map();
  await context.route(/(?:\/audio\/[^/]+\.wav|\/v1\/library\/tracks\/\d+\/file)(?:\?.*)?$/, async (route) => {
    const h = route.request().headers();
    if (h.range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(h.range);
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(WAV.length - 1, Number(m[2])) : Math.min(WAV.length - 1, start + 131071);
      return route.fulfill({
        status: 206,
        headers: {
          'content-type': 'audio/wav',
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${WAV.length}`,
          'content-length': String(end - start + 1),
        },
        body: WAV.subarray(start, end + 1),
      });
    }
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': String(WAV.length) },
      body: WAV,
    });
  });

  await context.route(/\/v1\/sources\/podcasts\/stream\/[^/?]+(?:\?.*)?$/, async (route) => {
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'audio/wav', 'accept-ranges': 'bytes', 'content-length': String(WAV.length) },
      body: WAV,
    });
  });

  await context.route(/\/v1\/pod-cover\.svg(?:\?.*)?$/, async (route) => {
    return route.fulfill({ status: 200, headers: { 'content-type': 'image/svg+xml' }, body: IMG_SVG });
  });

  await context.route(/\/v1\/sources$/, async (route) => {
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(makeSources(stateObj.sourcesEnabled !== false)) });
  });

  await context.route(/\/v1\/me$/, async (route) => {
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        role: listener ? 'listener' : 'owner',
        key: listener ? 'listener-alice' : null,
        name: listener ? 'Alice' : 'Owner',
        zones: listener ? ['z1'] : null,
        can: listener ? LISTENER_CAPS : (phone ? PHONE_CAPS : OWNER_CAPS),
      }),
    });
  });

  await context.route(/\/v1\/info$/, async (route) => {
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        name: phone ? 'This phone' : 'Fixture node',
        version: '0.2.4',
        api: 'v1',
        mode: phone ? 'phone' : 'node',
        offline: false,
        capabilities: phone ? PHONE_CAPS : OWNER_CAPS,
        library: { tracks: 1, albums: 1, artists: 2, files: 1, missing_files: 0 },
        zones: opts.zones ? opts.zones.length : 0,
      }),
    });
  });

  await context.route(/\/v1\/zones(\?.*)?$/, async (route) => {
    const zList = opts.zones ? opts.zones.map((z) => (stateObj.zoneState && stateObj.zoneState.id === z.id ? stateObj.zoneState : z)) : [];
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(zList) });
  });

  await context.route(/\/v1\/zones\/([^/]+)(?:\/queue)?$/, async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith('/queue')) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify((stateObj.zoneState && stateObj.zoneState.queue) || []) });
    }
    const zid = u.pathname.split('/')[3];
    const z = (stateObj.zoneState && stateObj.zoneState.id === zid ? stateObj.zoneState : null) || (opts.zones || []).find((x) => x.id === zid) || { id: zid, name: 'Kitchen', volume: 50, transport: 'stopped', queue: [] };
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(z) });
  });

  if (opts.zones && opts.zones.length) {
    await context.routeWebSocket(/\/v1\/events/, (ws) => {
      ws.onMessage((m) => {
        try {
          const j = JSON.parse(m);
          if (j.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: j.id }));
        } catch {}
      });
      ws.send(JSON.stringify({ type: 'snapshot', seq: 0, boot: 'fixture-boot', library_rev: 0, zones: opts.zones }));
    });
  }

  await context.route(/\/v1\/zones\/[^/]+\/(load|seek|transport)$/, async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const body = req.postData() ? JSON.parse(req.postData()) : {};
    stateObj.zoneCalls.push({ path: u.pathname, body });
    const zid = u.pathname.split('/')[3];
    const zBase = (opts.zones || []).find((z) => z.id === zid) || { id: zid, name: 'Living Room', volume: 50 };
    if (u.pathname.endsWith('/load')) {
      const q = (body.items || []).map((it, k) => ({ id: k + 1, ...it }));
      const idx = body.index || 0;
      const cur = q[idx] || null;
      stateObj.zoneState = {
        ...zBase,
        transport: 'playing',
        position_ms: body.position_ms || 0,
        queue: q,
        queue_index: idx,
        now_playing: cur ? { item: cur, position_ms: body.position_ms || 0, duration_ms: cur.duration_ms || 120000 } : null,
      };
    } else if (u.pathname.endsWith('/transport') && stateObj.zoneState) {
      if (body.action === 'seek') {
        if (stateObj.failSeek) {
          return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Cannot seek this stream' }) });
        }
        stateObj.zoneState.position_ms = body.position_ms || 0;
        if (stateObj.zoneState.now_playing) stateObj.zoneState.now_playing.position_ms = body.position_ms || 0;
      } else {
        stateObj.zoneState.transport = body.action === 'pause' ? 'paused' : body.action === 'stop' ? 'stopped' : 'playing';
      }
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(stateObj.zoneState || zBase) });
  });

  await context.route(/\/v1\/podcasts\/subscriptions(\/[^/?]+)?$/, async (route) => {
    const req = route.request();
    const m = req.method();
    if (m === 'POST') {
      const b = JSON.parse(req.postData() || '{}');
      stateObj.subscribeCalls.push(b.feed);
      stateObj.subscribed = true;
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'feed1',
          url: b.feed || SHOW_FEED,
          title: stateObj.showTitle,
          author: stateObj.author,
          image: IMG,
          episodes: 2,
          unplayed: [stateObj.ep1Played, stateObj.ep2Played].filter((p) => !p).length,
          refreshed: 1792000000,
        }),
      });
    }
    if (m === 'DELETE') {
      stateObj.subscribed = false;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ subscriptions: [] }) });
    }
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        subscriptions: stateObj.subscribed
          ? [{ id: 'feed1', url: SHOW_FEED, title: stateObj.showTitle, author: stateObj.author, image: IMG, episodes: 2, unplayed: [stateObj.ep1Played, stateObj.ep2Played].filter((p) => !p).length, refreshed: 1792000000 }]
          : [],
      }),
    });
  });

  await context.route(/\/v1\/podcasts\/new(\?.*)?$/, async (route) => {
    const allEps = [
      { id: EP2_ID, title: 'Episode 2: Tape Loops', url: epUrl(EP2_ID), duration_ms: 120000, published: 1792000000, feed_id: 'feed1', feed_title: stateObj.showTitle, image: IMG, position_ms: stateObj.ep2PosMs, played: stateObj.ep2Played },
      { id: EP1_ID, title: 'Episode 1: Bias Tones', url: epUrl(EP1_ID), duration_ms: 120000, published: 1791900000, feed_id: 'feed1', feed_title: stateObj.showTitle, image: IMG, position_ms: 0, played: stateObj.ep1Played },
    ];
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        episodes: stateObj.subscribed
          ? (stateObj.includePlayedInNew ? allEps : allEps.filter((e) => !e.played))
          : [],
      }),
    });
  });

  await context.route(/\/v1\/podcasts\/refresh$/, async (route) => {
    if (stateObj.delayNextRefresh) {
      const gate = stateObj.delayNextRefresh;
      stateObj.delayNextRefresh = null;
      if (gate.onStart) gate.onStart();
      await gate.wait;
    }
    stateObj.refreshCalls++;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ added: 0 }) });
  });

  await context.route(/\/v1\/podcasts\/progress\/[^/?]+$/, async (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop());
    const b = JSON.parse(route.request().postData() || '{}');
    if (stateObj.delayNextProgress) {
      const gate = stateObj.delayNextProgress;
      stateObj.delayNextProgress = null;
      if (gate.onStart) gate.onStart(b);
      await gate.wait;
    }
    stateObj.progressCalls.push({ id, ...b });
    const prevMeta = lastProgSeq.get(id);
    const stale = !!(b.writer && b.seq != null && prevMeta && prevMeta.writer === b.writer && b.seq <= prevMeta.seq);
    if (!stale && b.writer && b.seq != null) lastProgSeq.set(id, { writer: b.writer, seq: b.seq });
    if (!stale) {
      if (id === EP2_ID) {
        if (b.position_ms !== undefined) stateObj.ep2PosMs = b.position_ms;
        if (b.played !== undefined) stateObj.ep2Played = !!b.played;
      } else if (id === EP1_ID) {
        if (b.position_ms !== undefined) stateObj.ep1PosMs = b.position_ms;
        if (b.played !== undefined) stateObj.ep1Played = !!b.played;
      }
    }
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        position_ms: id === EP2_ID ? stateObj.ep2PosMs : (stateObj.ep1PosMs || 0),
        played: id === EP2_ID ? stateObj.ep2Played : stateObj.ep1Played,
        updated: 1792000001,
      }),
    });
  });

  await context.route(/\/v1\/podcasts\/shows\/([^/?]+)$/, async (route) => {
    const reqId = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop());
    stateObj.showRequests.push(reqId);
    if (stateObj.sourcesEnabled === false) {
      return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Podcasts are turned off' }) });
    }
    if (stateObj.delayShow) {
      const w = stateObj.delayShow;
      stateObj.delayShow = null;
      if (w.onStart) w.onStart();
      await w.wait;
    }
    if (!stateObj.subscribed && !reqId.startsWith('feed:')) {
      try {
        return await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `no podcast ${reqId}` }) });
      } catch {
        return;
      }
    }
    try {
      return await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          source: 'Podcasts',
          id: stateObj.subscribed ? 'feed1' : SHOW_ID,
          title: stateObj.showTitle,
          creator: stateObj.author,
          image: IMG,
          url: SHOW_FEED,
          feed_id: stateObj.subscribed ? 'feed1' : null,
          feed_url: SHOW_FEED,
          subscribed: stateObj.subscribed,
          description: stateObj.description,
          tracks: [
            { track_no: 1, title: 'Episode 2: Tape Loops', artist: stateObj.author, url: epUrl(EP2_ID), duration_ms: 120000, published: 1792000000, format: 'MP3', ep_id: EP2_ID, position_ms: stateObj.ep2PosMs, played: stateObj.ep2Played },
            { track_no: 2, title: 'Episode 1: Bias Tones', artist: stateObj.author, url: epUrl(EP1_ID), duration_ms: 120000, published: 1791900000, format: 'MP3', ep_id: EP1_ID, position_ms: stateObj.ep1PosMs || 0, played: stateObj.ep1Played },
          ],
        }),
      });
    } catch {
      /* aborted in-flight */
    }
  });

  await context.route(/\/v1\/sources\/podcasts\/downloads$/, async (route) => {
    const b = JSON.parse(route.request().postData() || '{}');
    (stateObj.downloadCalls = stateObj.downloadCalls || []).push(b);
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: 'dl1', title: 'Podcast episode', total: 1 }) });
  });

  await context.route(/\/v1\/sources\/downloads$/, async (route) => {
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify([]) });
  });

  await context.route(/\/v1\/item\/album\/lib-pod1$/, async (route) => {
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        kind: 'album',
        id: 'lib-pod1',
        title: stateObj.showTitle,
        artist: { name: stateObj.author, id: 'ar-pod1' },
        source: 'Podcasts',
        source_id: 'podcasts',
        feed_id: stateObj.subscribed ? 'feed1' : null,
        feed_url: SHOW_FEED,
        subscribed: stateObj.subscribed,
        plays_from: { service: 'podcasts', kind: 'podcast', id: stateObj.subscribed ? 'feed1' : SHOW_ID, url: SHOW_FEED, label: 'Podcasts', mode: 'full' },
        songs: [{ track_id: 1, title: 'Episode 2: Tape Loops', artist: stateObj.author, duration_ms: 120000, uri: epUrl(EP2_ID), ep_id: EP2_ID }],
        versions: [],
        also_on: [],
        open_on: [],
        related: [],
        concerts: [],
        albums: [],
        about: [],
      }),
    });
  });

  await context.route(/\/v1\/me\/prefs$/, async (route) => {
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ home_layout: { applies: 'default', value: null }, discover_layout: { applies: 'default', value: null }, quality: {} }),
    });
  });

  await context.route(/\/v1\/(?:home|discover\/explore)(?:\/([^/?]+))?(\?.*)?$/, async (route) => {
    const u = new URL(route.request().url());
    const parts = u.pathname.split('/');
    const sec = parts[3] === 'explore' ? parts[4] : parts[3];
    const item = {
      kind: 'podcast',
      title: stateObj.showTitle,
      artist: stateObj.author,
      uri: 'https://podcasts.apple.com/us/podcast/analog-hours/id999',
      page: 'https://podcasts.apple.com/us/podcast/analog-hours/id999',
      feed_url: SHOW_FEED,
      image: IMG,
      reason: 'Pubky feed',
    };
    if (!sec) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sections: [{ id: 'podcasts', title: 'Podcasts' }] }) });
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ section: sec, items: sec === 'podcasts' ? [item] : [], tags: [] }) });
  });

  await context.route(/\/v1\/search(\?.*)?$/, async (route) => {
    const u = new URL(route.request().url());
    const scope = u.searchParams.get('in') || 'everywhere';
    const lines = [];
    if (scope === 'pubky' || scope === 'everywhere') {
      lines.push(JSON.stringify({
        source: 'pubky',
        status: 'ok',
        ms: 12,
        hits: [{
          id: SHOW_ID,
          kind: 'podcast',
          title: stateObj.showTitle,
          subtitle: stateObj.author,
          page: 'https://podcasts.apple.com/us/podcast/analog-hours/id999',
          uri: 'https://podcasts.apple.com/us/podcast/analog-hours/id999',
          feed_url: SHOW_FEED,
          source: 'pubky',
          keys: [`pod:${SHOW_ID}`],
        }],
      }));
    }
    if (scope === 'podcasts') {
      lines.push(JSON.stringify({
        source: 'podcasts',
        status: 'ok',
        ms: 15,
        hits: [{
          id: SHOW_ID,
          kind: 'podcast',
          title: stateObj.showTitle,
          subtitle: stateObj.author,
          page: SHOW_FEED,
          uri: `podcasts:show:${SHOW_ID}`,
          feed_url: SHOW_FEED,
          source: 'podcasts',
          keys: [`pod:${SHOW_ID}`],
        }],
      }));
    }
    return route.fulfill({ contentType: 'application/x-ndjson', body: lines.join('\n') + (lines.length ? '\n' : '') });
  });
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const width of [390, 1280]) {
      const mobile = width < 600;
      const st = {
        showTitle: 'Analog Hours',
        author: 'Mina Reid',
        description: 'Weekly conversations on tape loops, modular patching, and field recording.',
        subscribed: true,
        ep2PosMs: 45000,
        ep2Played: false,
        ep1Played: true,
        subscribeCalls: [],
        refreshCalls: 0,
        progressCalls: [],
        showRequests: [],
        zoneCalls: [],
        zoneState: null,
      };
      const { context, page, state } = await fx.create(browser, width, {
        mobile,
        touch: mobile,
        realAudio: true,
        zone: 'browser',
      });
      await setupPodcastRoutes(context, st, { phone: mobile, listener: false });

      // 1. No new top-level Podcasts menu item; Library > Podcasts chip exists.
      await fx.go(page, '/library');
      await until(() => page.locator('#libnav [data-libnav="podcasts"], .libnav [data-libnav="podcasts"]').count().then((n) => n > 0), 'Library Podcasts chip');
      const mainMenuHasPodcasts = await page.evaluate(() => {
        const nav = [...document.querySelectorAll('#sidebar nav a, #sidebar .nav-item, #bnav .bnav')];
        return nav.some((el) => /\bpodcasts\b/i.test(el.textContent || ''));
      });
      assert.equal(mainMenuHasPodcasts, false, `${width}px: no top-level Podcasts nav item`);

      // Open Library > Podcasts via chip
      await page.click('.libnav [data-libnav="podcasts"]');
      await until(() => page.evaluate(() => /Analog Hours/.test(document.body.innerText) && /Episode 2: Tape Loops/.test(document.body.innerText) && !!document.querySelector('#podnew [data-podeprow]')), 'Library > Podcasts content');
      const hubCheck = await page.evaluate(() => {
        const subs = document.querySelector('#podsubs');
        const news = document.querySelector('#podnew');
        const form = document.querySelector('#podaddform');
        const ref = document.querySelector('#podrefbtn');
        const subMeta = subs?.querySelector('.sub')?.textContent || '';
        const newCount = news?.querySelector('.section-head .count')?.textContent?.trim() || '';
        const epRows = [...(news?.querySelectorAll('[data-podeprow]') || [])];
        const firstSub = epRows[0]?.querySelector('.sub');
        const subRect = firstSub && firstSub.getBoundingClientRect();
        const resumePill = [...(news?.querySelectorAll('.name button, .name .btn') || [])].some((el) => /Resume/i.test(el.textContent || ''));
        return {
          gapSubsForm: subs && form ? Math.round(form.getBoundingClientRect().top - subs.getBoundingClientRect().bottom) : -1,
          gapNewForm: news && form ? Math.round(form.getBoundingClientRect().top - news.getBoundingClientRect().bottom) : -1,
          gapSubsNew: news && subs ? Math.round(news.getBoundingClientRect().top - subs.getBoundingClientRect().bottom) : -1,
          tapTargets: [...document.querySelectorAll('#podaddform .btn, #podsubs [data-podunsub], #podnew .icon-btn')].map((el) => {
            const r = el.getBoundingClientRect();
            return { id: el.id || el.dataset.podunsub || el.getAttribute('aria-label') || el.className, w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), inner: window.innerWidth };
          }),
          subMeta,
          newCount,
          epCount: epRows.length,
          hasResumeText: /0:45 of 2:00/.test(firstSub?.textContent || ''),
          resumeVisible: !!(subRect && subRect.width > 0 && subRect.right <= window.innerWidth),
          resumePill,
          refUsesScan: !!ref?.querySelector('use[href="#i-scan"]'),
          refText: ref?.textContent?.trim() || '',
        };
      });
      assert.ok(hubCheck.gapSubsNew >= 24, `${width}px: New episodes has spacing above it like other sections (got ${hubCheck.gapSubsNew}px)`);
      assert.ok(hubCheck.gapSubsForm >= 24 && hubCheck.gapNewForm >= 24, `${width}px: Subscribe by RSS form sits below Subscribed shows and New episodes (subs->form=${hubCheck.gapSubsForm}px, new->form=${hubCheck.gapNewForm}px)`);
      assert.match(hubCheck.subMeta, /1 unplayed/, `${width}px: show says 1 unplayed`);
      assert.equal(hubCheck.newCount, '1', `${width}px: New episodes count matches 1 unplayed (got ${hubCheck.newCount})`);
      assert.equal(hubCheck.epCount, 1, `${width}px: New episodes lists only the 1 unplayed episode`);
      assert.equal(hubCheck.resumePill, false, `${width}px: no Resume pill button crowding row title`);
      assert.ok(hubCheck.hasResumeText && hubCheck.resumeVisible, `${width}px: resume time "0:45 of 2:00" visible in subtitle`);
      assert.equal(hubCheck.refUsesScan, false, `${width}px: Refresh does not use scan-frame icon`);
      assert.equal(hubCheck.refText, 'Refresh', `${width}px: Refresh button labelled Refresh`);
      if (mobile) {
        assert.ok(hubCheck.tapTargets.length >= 4 && hubCheck.tapTargets.every((t) => t.h >= 44 && t.w >= 44), `${width}px: all Library > Podcasts hub buttons >= 44px (${JSON.stringify(hubCheck.tapTargets)})`);
        assert.ok(hubCheck.tapTargets.every((t) => t.right <= t.inner), `${width}px: Library > Podcasts hub buttons stay inside viewport (${JSON.stringify(hubCheck.tapTargets)})`);
      }
      await fx.cleanCopy(page);
      await page.screenshot({ path: path.join(SHOTS, `library-podcasts-${width}.png`) });

      // Even if a backend returns a played episode in /v1/podcasts/new, Library > Podcasts keeps New episodes aligned with unplayed.
      st.includePlayedInNew = true;
      await fx.go(page, '/podcasts');
      await until(() => page.evaluate(() => !!document.querySelector('#podnew [data-podeprow]')), 'Library > Podcasts reload with played filter check');
      const filteredNewCount = await page.evaluate(() => ({
        count: document.querySelector('#podnew .section-head .count')?.textContent?.trim() || '',
        rows: document.querySelectorAll('#podnew [data-podeprow]').length,
        hasEp1: /Episode 1: Bias Tones/.test(document.querySelector('#podnew')?.textContent || ''),
      }));
      assert.equal(filteredNewCount.count, '1', `${width}px: New episodes heading count excludes played episodes`);
      assert.equal(filteredNewCount.rows, 1, `${width}px: New episodes rows exclude played episodes`);
      assert.equal(filteredNewCount.hasEp1, false, `${width}px: played episode omitted from New episodes`);
      st.includePlayedInNew = false;

      if (mobile) {
        await page.locator('[data-podmore="0"]').click();
        await until(() => page.locator('[role="menu"] button').filter({ hasText: /Download/i }).count().then((n) => n > 0), 'Download menu item in phone mode');
        await page.locator('[role="menu"] button').filter({ hasText: /Download/i }).first().click();
        await until(() => (st.downloadCalls || []).some((d) => d.id === `track:${EP2_ID}`), `Download requested for track:${EP2_ID}`);
        await until(() => page.evaluate(() => !history.state || !history.state.transient), 'Menu transient popped');
      }

      // Item page (/album/...) with podcast plays_from -> ⋯ -> Open podcast show page
      await fx.go(page, '/album/lib-pod1');
      await until(() => page.locator('#imore').isVisible(), 'Item page More button');
      await page.click('#imore');
      await until(() => page.locator('[role="menu"] button').filter({ hasText: 'Open podcast show page' }).count().then((n) => n > 0), 'Open podcast show page menu entry');
      await page.locator('[role="menu"] button').filter({ hasText: 'Open podcast show page' }).first().click();
      await until(() => new URL(page.url()).pathname.startsWith('/podcast/'), 'Opened Show page from Item menu');

      // 2. Discover podcasts row (#ex-podcasts on /search) click opens Show page in-app (not external URL).
      await fx.go(page, '/search');
      await until(() => page.evaluate(() => /Analog Hours/.test(document.querySelector('#ex-podcasts')?.textContent || '')), 'Discover podcast tile');
      await page.locator('#ex-podcasts .tile, #ex-podcasts [data-tile], #ex-podcasts .list-row').filter({ hasText: 'Analog Hours' }).first().click();
      await until(() => page.evaluate(() => /Analog Hours/.test(document.querySelector('#main h1')?.textContent || '') && !!document.querySelector('#podsub')), 'Show page from Discover tile');
      assert.ok(new URL(page.url()).pathname.startsWith('/podcast/'), `${width}px: route is /podcast/...`);

      // 3. Show page features: singular Podcast eyebrow, action row without lone ⋯, cover, description, Subscribed toggle, episode length, date, Played + calm 0:45 of 2:00.
      const showCheck = await page.evaluate(() => {
        const eyebrow = document.querySelector('.artist-hero .eyebrow');
        const byFirst = document.querySelector('.src-tracks > .track .by');
        const br = byFirst && byFirst.getBoundingClientRect();
        const resumePill = [...document.querySelectorAll('.src-tracks .title button, .src-tracks .title .btn')].some((el) => /Resume/i.test(el.textContent || ''));
        const tracks = [...document.querySelectorAll('.src-tracks > .track')];
        const rowsDisjoint = tracks.every((tr, idx) => {
          const b = tr.getBoundingClientRect();
          const kidsOk = [...tr.querySelectorAll('button, .title, .by')].every((el) => el.getBoundingClientRect().bottom <= b.bottom + 1);
          const nextOk = idx + 1 >= tracks.length || b.bottom <= tracks[idx + 1].getBoundingClientRect().top + 1;
          return kidsOk && nextOk;
        });
        const actEls = [...document.querySelectorAll('#main .artist-hero .actions button')].filter((e) => getComputedStyle(e).display !== 'none');
        const actRects = actEls.map((e) => {
          const b = e.getBoundingClientRect();
          return { id: e.id, mid: b.top + b.height / 2, top: b.top, right: b.right, w: b.width, h: b.height };
        });
        const playRow = actRects.filter((x) => ['aplay', 'ashuffle', 'aheart', 'amenu'].includes(x.id));
        const rowMids = playRow.map((x) => x.mid);
        const menuRect = actRects.find((x) => x.id === 'amenu');
        return {
          eyebrow: eyebrow?.textContent?.trim() || '',
          eyebrowUpper: eyebrow ? getComputedStyle(eyebrow).textTransform === 'uppercase' : false,
          bio: document.querySelector('.artist-hero .bio')?.textContent || '',
          subText: document.querySelector('#podsub')?.textContent?.trim() || '',
          played: /played/i.test(document.querySelector('.src-tracks')?.textContent || ''),
          resumeInBy: /0:45 of 2:00/.test(byFirst?.textContent || ''),
          resumeVisible: !!(br && br.width > 0 && br.right <= window.innerWidth),
          resumePill,
          rowsDisjoint,
          len: /2:00/.test(document.body.innerText),
          date: /2026/.test(document.querySelector('.src-tracks')?.textContent || ''),
          hasCover: !!document.querySelector('.artist-hero .portrait img'),
          actRects,
          playRowOneLine: playRow.length === 4 && Math.max(...rowMids) - Math.min(...rowMids) <= 2,
          menuNotAlone: !!menuRect && actRects.filter((x) => Math.abs((x.mid) - menuRect.mid) <= 4).length >= 2,
          allTargets44: actRects.every((x) => x.w >= 44 && x.h >= 44),
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      assert.equal(showCheck.eyebrow, 'Podcast', `${width}px: eyebrow is singular Podcast (got ${showCheck.eyebrow})`);
      assert.equal(showCheck.eyebrowUpper, true, `${width}px: eyebrow styled uppercase`);
      assert.ok(showCheck.bio.includes('tape loops'), `${width}px: show bio present`);
      assert.equal(showCheck.subText, 'Subscribed', `${width}px: Subscribed toggle shown`);
      assert.equal(showCheck.resumePill, false, `${width}px: no Resume pill button crowding show episode title`);
      assert.ok(showCheck.played && showCheck.resumeInBy && showCheck.resumeVisible && showCheck.rowsDisjoint && showCheck.len && showCheck.date && showCheck.hasCover, `${width}px: show metadata & resume time visible/unclipped: ${JSON.stringify(showCheck)}`);
      assert.ok(showCheck.menuNotAlone, `${width}px: ⋯ button is not alone on its own line (${JSON.stringify(showCheck.actRects)})`);
      assert.ok(showCheck.overflow <= 0, `${width}px: no sideways overflow (${showCheck.overflow})`);
      if (mobile) {
        assert.ok(showCheck.playRowOneLine, `${width}px: Play, Shuffle, Bookmark, ⋯ share one row (${JSON.stringify(showCheck.actRects)})`);
        assert.ok(showCheck.allTargets44, `${width}px: all show action buttons >= 44px (${JSON.stringify(showCheck.actRects)})`);
      }
      await fx.cleanCopy(page);
      await page.screenshot({ path: path.join(SHOTS, `show-page-${width}.png`) });

      // Unsubscribe toggles cleanly on feed: URL without error; Subscribe re-subscribes by feed.
      await page.click('#podsub');
      await until(() => page.evaluate(() => document.querySelector('#podsub')?.textContent?.trim() === 'Subscribe'), 'Unsubscribed state');
      await page.click('#podsub');
      await until(() => page.evaluate(() => document.querySelector('#podsub')?.textContent?.trim() === 'Subscribed'), 'Re-subscribed state');
      assert.ok(st.subscribeCalls.includes(SHOW_FEED), `${width}px: subscribed by feed URL`);

      // 4. Search Pubky feed hit opens Show page in-app too.
      await fx.go(page, '/search');
      await page.fill('#search', 'analog');
      await page.press('#search', 'Enter');
      await until(() => page.locator('[data-sother="podcast:0"]').count().then((n) => n > 0), 'Search podcast hit');
      const hitRole = await page.locator('[data-sother="podcast:0"]').getAttribute('role');
      assert.equal(hitRole, 'button', `${width}px: Pubky podcast search hit opens in-app button, not link`);
      await page.click('[data-sother="podcast:0"]');
      await until(() => page.evaluate(() => /Analog Hours/.test(document.querySelector('#main h1')?.textContent || '') && !!document.querySelector('#podsub')), 'Show page from Search');

      // 5. Playing in-progress episode resumes around 45 s; Now playing has -15 s, speed, +30 s.
      await page.locator('[data-aplay="0"]').first().click();
      await until(() => page.evaluate(() => { const a = document.querySelector('audio'); return a && !a.paused && a.currentTime >= 43; }), 'Audio resumed near 45s');

      // Open Now playing sheet/overlay via #npart
      await page.waitForSelector('#npart', { timeout: 6000 });
      await page.click('#npart');
      await until(() => page.locator('#npback15').isVisible(), 'Now playing -15s button visible');
      assert.equal(await page.locator('#npspeed').isVisible(), true, `${width}px: playback speed visible on browser output`);
      assert.equal(await page.locator('#npfwd30').isVisible(), true, `${width}px: +30s visible`);

      // Cycle speed -> 1.25x and verify real HTMLAudioElement.playbackRate
      await page.click('#npspeed');
      await until(() => page.evaluate(() => document.querySelector('audio')?.playbackRate === 1.25), 'playbackRate set to 1.25');
      assert.match(await page.textContent('#npspeed'), /1\.25/, `${width}px: speed button displays 1.25`);

      // +30s and -15s update audio.currentTime
      const tBefore = await page.evaluate(() => document.querySelector('audio').currentTime);
      await page.click('#npfwd30');
      await until(() => page.evaluate((b) => document.querySelector('audio').currentTime >= b + 25, tBefore), '+30s seek applied');
      const tAfterFwd = await page.evaluate(() => document.querySelector('audio').currentTime);
      await page.click('#npback15');
      await until(() => page.evaluate((b) => document.querySelector('audio').currentTime <= b - 12, tAfterFwd), '-15s seek applied');

      await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
      await fx.cleanCopy(page);
      await page.screenshot({ path: path.join(SHOTS, `now-playing-podcast-${width}.png`) });

      // Hold older progress PUT, seek again, trigger real pagehide/reload, and verify newer keepalive seq wins.
      let delayedResolve;
      let delayedStarted = false;
      st.delayNextProgress = {
        onStart: () => { delayedStarted = true; },
        wait: new Promise((r) => { delayedResolve = r; }),
      };
      await page.click('#npfwd30');
      await until(() => delayedStarted, 'Older PUT held in-flight');
      await page.evaluate(() => { const a = document.querySelector('audio'); if (a) a.currentTime = 92; });
      await page.reload();
      await until(() => st.progressCalls.some((c) => c.id === EP2_ID && c.position_ms >= 90000), 'pagehide keepalive wrote newer position');
      const posAfterPagehide = st.ep2PosMs;
      delayedResolve();
      await until(() => st.progressCalls.filter((c) => c.id === EP2_ID && c.writer).length >= 2, 'Delayed older PUT finished');
      assert.equal(st.ep2PosMs, posAfterPagehide, `${width}px: delayed older PUT did not overwrite newer pagehide position`);

      // After real reload, restored bar preserves saved position and playbackRate cleanly on Play.
      await until(() => page.evaluate(() => { const p = document.querySelector('.player'); return p && !p.dataset.stale && window.pmPlayer && window.pmPlayer.queue().some((it) => it.ep_id === 'ep-analog-2') && !!document.querySelector('#toggle'); }), 'Player bar restored after reload');
      await page.click('#toggle');
      await until(() => page.evaluate(() => { const a = document.querySelector('audio'); return a && !a.paused && a.playbackRate === 1.25 && a.currentTime >= 85; }), `${width}px: reload restored playbackRate and position`);

      // Music track resets playbackRate to 1 and hides podcast controls.
      await fx.go(page, mobile ? '/downloads' : '/tracks');
      await until(() => page.locator('#tracks [data-play], .track').count().then((n) => n > 0), 'Tracks list');
      await page.locator('.track').first().click();
      await until(() => page.evaluate(() => document.querySelector('audio')?.playbackRate === 1), 'Music resets playbackRate to 1');

      assert.deepEqual(state.errors, [], `${width}px: zero page errors`);
      assert.equal(await page.locator('#toast.show.error').count(), 0, `${width}px: zero error toasts`);
      await context.close();
    }

    // 6. Node listener isolation + node zone load(position_ms) + hidden speed button when output has no speed.
    const lstState = {
      showTitle: 'Listener Cast',
      author: 'Alice Host',
      description: 'Listener-only feed',
      subscribed: true,
      ep2PosMs: 65000,
      ep2Played: false,
      ep1Played: false,
      subscribeCalls: [],
      refreshCalls: 0,
      progressCalls: [],
      showRequests: [],
      zoneCalls: [],
      zoneState: null,
    };
    const { context: lctx, page: lpage, state: lfstate } = await fx.create(browser, 390, {
      mobile: true,
      touch: true,
      zone: 'z1',
    });
    await setupPodcastRoutes(lctx, lstState, {
      phone: false,
      listener: true,
      zones: [{ id: 'z1', name: 'Kitchen', volume: 50, transport: 'stopped', queue: [] }],
    });
    await fx.go(lpage, '/podcasts');
    await until(() => lpage.evaluate(() => /Listener Cast/.test(document.body.innerText) && /1:05 of 2:00/.test(document.body.innerText)), 'Listener > Library > Podcasts');
    assert.equal(await lpage.locator('.libnav [data-libnav="home"]').count(), 0, 'Listener has no Home chip in Library');
    assert.equal(await lpage.locator('.libnav [data-libnav="podcasts"]').count(), 1, 'Listener has Podcasts chip in Library');

    await lpage.waitForSelector('[data-pod-play]', { timeout: 6000 });
    await until(() => lpage.evaluate(() => typeof state === 'undefined' || !document.querySelector('.zone-name')?.textContent?.includes('connecting')), 'Zone ready');
    await lpage.locator('[data-pod-play]').first().click();
    await until(() => lstState.zoneCalls.some((c) => c.path.endsWith('/load')), `Zone /load called (saw ${JSON.stringify(lstState.zoneCalls)})`);
    const loadCall = lstState.zoneCalls.find((c) => c.path.endsWith('/load'));
    assert.equal(loadCall.body.position_ms, 65000, `Node zone load receives resume position_ms (${JSON.stringify(loadCall.body)})`);
    assert.equal(loadCall.body.items[0].ep_id, EP2_ID, 'Node zone load receives ep_id');

    // Open Now playing on node zone: -15 s / +30 s present, speed absent.
    await lpage.locator('#npart, #np').first().click();
    await until(() => lpage.locator('#npback15').isVisible(), 'Zone Now playing -15s visible');
    assert.equal(await lpage.locator('#npspeed').count(), 0, 'Node zone omits playback speed control');
    // Failed zone seek rolls back optimistic position and #nppos instead of sticking.
    lstState.failSeek = true;
    await lpage.click('#npfwd30');
    await until(() => lpage.locator('#toast.show.error').count().then((n) => n > 0), 'Zone seek error toast shown');
    await until(() => lpage.evaluate(() => document.querySelector('#nppos')?.textContent?.trim() === '1:05'), 'Zone seek failure rolled back #nppos to 1:05');
    lstState.failSeek = false;
    await lpage.click('#npfwd30');
    await until(() => lstState.zoneCalls.some((c) => c.path.endsWith('/transport') && c.body.action === 'seek' && c.body.position_ms === 95000), `Zone +30s sends transport seek (saw ${JSON.stringify(lstState.zoneCalls)})`);

    await fx.cleanCopy(lpage);
    assert.deepEqual(lfstate.errors, [], 'Listener: zero page errors');
    await lctx.close();

    // 7. Multi-episode auto-resume (browser audio + node zone load + simulated Android native player),
    //    delayed Discover playPodcastTile cancellation, and disabled Podcasts search fallback.
    const multiState = {
      showTitle: 'Multi Ep Show',
      author: 'Mina Reid',
      description: 'Two episodes with saved resume points',
      subscribed: true,
      ep2PosMs: 45000,
      ep2Played: false,
      ep1PosMs: 70000,
      ep1Played: false,
      subscribeCalls: [],
      refreshCalls: 0,
      progressCalls: [],
      showRequests: [],
      zoneCalls: [],
      zoneState: { id: 'z1', name: 'Kitchen', volume: 50, transport: 'stopped', queue: [] },
    };
    const { context: mctx, page: mpage, state: mfstate } = await fx.create(browser, 1280, {
      realAudio: true,
      zone: 'browser',
    });
    await mctx.addInitScript(() => {
      window.__openedUrls = [];
      window.open = (u) => { window.__openedUrls.push(String(u)); return {}; };
    });
    await setupPodcastRoutes(mctx, multiState, {
      phone: false,
      listener: false,
      zones: [{ id: 'z1', name: 'Kitchen', volume: 50, transport: 'stopped', queue: [] }],
    });
    await mctx.route(/\/v1\/discover\/explore(?:\/([^/?]+))?(\?.*)?$/, async (route) => {
      const u = new URL(route.request().url());
      const sec = u.pathname.split('/')[4];
      if (!sec) {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ sections: [{ id: 'podcasts', title: 'Podcasts' }, { id: 'albums', title: 'Albums' }] }) });
      }
      if (sec === 'podcasts') {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ section: sec, items: [{ kind: 'podcast', title: multiState.showTitle, artist: multiState.author, uri: 'https://podcasts.apple.com/us/podcast/multi/id99', page: 'https://podcasts.apple.com/us/podcast/multi/id99', feed_url: SHOW_FEED, image: IMG }], tags: [] }) });
      }
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ section: sec, items: [{ kind: 'album', title: 'Journey', artist: 'Sefa', uri: 'album:lib-7', page: '/library/albums/7', in_library: { id: 1 }, playable: 'track:1' }], tags: [] }) });
    });

    // Browser 2-episode sequential resume: EP2 finishes near end -> EP1 auto-resumes at 70 s, EP2 stays played=true.
    await fx.go(mpage, `/podcast/${encodeURIComponent(SHOW_ID)}`);
    await until(() => mpage.locator('#aplay').isVisible(), 'Multi-ep Show page Play button');
    await mpage.click('#aplay');
    await until(() => mpage.evaluate(() => { const a = document.querySelector('audio'); return a && !a.paused && a.readyState >= 1 && !a.seeking && a.currentTime >= 43; }) && multiState.progressCalls.some((c) => c.id === EP2_ID && c.position_ms >= 44000), 'Browser multi-ep EP2 resumed at ~45 s');
    await mpage.evaluate(() => {
      const a = document.querySelector('audio');
      window.__ep1Events = [];
      if (a) {
        const record = (ev) => {
          const title = document.querySelector('#np .np-title, .player .title')?.textContent || '';
          if (title.includes('Episode 1: Bias Tones')) {
            window.__ep1Events.push({ ev: ev.type, t: a.currentTime });
          }
        };
        a.addEventListener('seeked', record);
        a.addEventListener('playing', record);
        a.currentTime = 119.8;
      }
    });
    await until(() => mpage.evaluate(() => { const a = document.querySelector('audio'); const t = document.querySelector('#np .np-title')?.textContent || ''; return a && !a.paused && !a.seeking && (window.__ep1Events || []).length > 0 && a.currentTime >= 68 && t.includes('Episode 1: Bias Tones'); }), 'Browser EP1 auto-resumed near 70 s after EP2 ended');
    const ep1Events = await mpage.evaluate(() => window.__ep1Events);
    assert.ok(ep1Events.some((e) => e.t >= 68 && e.t <= 75), `Browser EP1 started near 70 s (saw ${JSON.stringify(ep1Events)})`);
    assert.equal(multiState.ep2Played, true, 'EP2 remained marked played=true after advancing to EP1');

    // Delayed Discover playPodcastTile overtaken by switching zone and playing another Album.
    let releaseDelayedShow;
    let delayedShowStarted = false;
    multiState.delayShow = {
      onStart: () => { delayedShowStarted = true; },
      wait: new Promise((r) => { releaseDelayedShow = r; }),
    };
    await fx.go(mpage, '/search');
    await until(() => mpage.locator('#ex-podcasts [data-tileplay]').isVisible(), 'Discover podcast Play button');
    await mpage.click('#ex-podcasts [data-tileplay]');
    await until(() => delayedShowStarted, 'Slow show fetch started');
    // Play a library track on Browser while slow podcast fetch is still pending, AND switch zone UI.
    await mpage.evaluate(() => { window.pmPlayer && window.pmPlayer.play([{ uri: 'track:1', track_id: 1, title: 'Journey Through Time', duration_ms: 240000 }]); });
    await until(() => mpage.evaluate(() => window.pmPlayer && window.pmPlayer.now().src.includes('/library/tracks/1/file')), 'Album/track started on Browser');
    await mpage.click('#zonebtn');
    await until(() => mpage.locator('#zonepop [data-zone="z1"]').isVisible(), 'Zone menu open');
    await mpage.click('#zonepop [data-zone="z1"]');
    await fx.landed(mpage, /\/v1\/podcasts\/shows\//, releaseDelayedShow);
    assert.equal(multiState.zoneCalls.filter((c) => c.path.endsWith('/load')).length, 0, 'Late Discover podcast response did not overwrite switched zone or newer Browser track');
    assert.equal(await mpage.evaluate(() => window.pmPlayer.now().src.includes('/library/tracks/1/file')), true, 'Newer Browser track remained playing after late podcast fetch');

    // Node zone load receives resume_ms for ALL queued episodes, not just index 0.
    // Navigate in-app so init script does not reset localStorage['pm.zone'] back to 'browser'.
    multiState.ep2PosMs = 45000;
    multiState.ep2Played = false;
    multiState.ep1PosMs = 70000;
    multiState.ep1Played = false;
    await until(() => mpage.evaluate(() => document.querySelector('#zonename')?.textContent?.trim() === 'Kitchen'), 'Switched active zone to Kitchen');
    await mpage.locator('#ex-podcasts .tile, #ex-podcasts [data-tile], #ex-podcasts .list-row').filter({ hasText: 'Multi Ep Show' }).first().click();
    await until(() => mpage.locator('#aplay').isVisible(), 'Zone multi-ep Play button');
    await mpage.click('#aplay');
    await until(() => multiState.zoneCalls.some((c) => c.path.endsWith('/load')), 'Zone multi-ep /load sent');
    const multiLoad = multiState.zoneCalls.find((c) => c.path.endsWith('/load'));
    assert.equal(multiLoad.body.position_ms, 45000, 'Zone /load starts episode 0 at 45s');
    assert.equal(multiLoad.body.items[1].ep_id, EP1_ID);
    assert.equal(multiLoad.body.items[1].resume_ms, 70000, 'Zone /load carries resume_ms on later queued episodes');

    // Disabled Podcasts: Search click opens external link fallback instead of navigating to 404 Show page.
    multiState.sourcesEnabled = false;
    await fx.go(mpage, '/search');
    await mpage.fill('#search', 'analog');
    await mpage.press('#search', 'Enter');
    await until(() => mpage.locator('[data-sother="podcast:0"]').isVisible(), 'Podcast hit shown while disabled');
    const offRole = await mpage.locator('[data-sother="podcast:0"]').getAttribute('role');
    assert.equal(offRole, 'link', 'Disabled Podcasts renders external link role instead of broken in-app Show button');
    await mpage.click('[data-sother="podcast:0"]');
    await until(() => mpage.evaluate(() => (window.__openedUrls || []).includes('https://podcasts.apple.com/us/podcast/analog-hours/id999')), 'Disabled Podcasts opens external URL');
    assert.ok(!new URL(mpage.url()).pathname.startsWith('/podcast/'), 'Did not navigate to broken /podcast/ page');

    assert.deepEqual(mfstate.errors, [], 'Multi/Discover/Disabled: zero page errors');
    await mctx.close();

    // 8. Native Android player mock: native_ahead skips queued resume_ms episodes and native ended advances with atMs=70000.
    const natState = {
      showTitle: 'Native App Cast',
      author: 'Mina Reid',
      description: 'Native player resume check',
      subscribed: true,
      ep2PosMs: 45000,
      ep2Played: false,
      ep1PosMs: 70000,
      ep1Played: false,
      subscribeCalls: [],
      refreshCalls: 0,
      progressCalls: [],
      showRequests: [],
      zoneCalls: [],
      zoneState: null,
    };
    const { context: nctx, page: npage, state: nfstate } = await fx.create(browser, 390, {
      mobile: true,
      touch: true,
      zone: 'browser',
    });
    await nctx.addInitScript(() => {
      window.__natCalls = [];
      let endedCount = 0;
      let curUrl = '';
      window.pmDesktop = { nativePlayer: true };
      window.__TAURI_INTERNALS__ = {
        invoke: async (cmd, args) => {
          window.__natCalls.push({ cmd, args });
          if (cmd === 'native_load') {
            curUrl = args.url || '';
            window.dispatchEvent(new CustomEvent('pmdesktop:native', {
              detail: { url: curUrl, transport: 'playing', position_ms: args.atMs || 0, duration_ms: 120000, ended: endedCount, advanced: 0, missed_seeks: 0 },
            }));
          } else if (cmd === 'native_pause') {
            window.dispatchEvent(new CustomEvent('pmdesktop:native', {
              detail: { url: curUrl, transport: 'paused', position_ms: 46000, duration_ms: 120000, ended: endedCount, advanced: 0, missed_seeks: 0 },
            }));
          }
        },
      };
      window.__emitNativeEnd = () => {
        endedCount += 1;
        window.dispatchEvent(new CustomEvent('pmdesktop:native', {
          detail: { url: curUrl, transport: 'stopped', position_ms: 120000, duration_ms: 120000, ended: endedCount, advanced: 0, missed_seeks: 0 },
        }));
      };
    });
    await setupPodcastRoutes(nctx, natState, { phone: true, listener: false });
    await fx.go(npage, `/podcast/${encodeURIComponent(SHOW_ID)}`);
    await until(() => npage.locator('#aplay').isVisible(), 'Native Show Play button');
    await npage.click('#aplay');
    await until(() => npage.evaluate(() => (window.__natCalls || []).some((c) => c.cmd === 'native_load')), 'native_load called for EP2');
    const firstNat = await npage.evaluate(() => window.__natCalls.find((c) => c.cmd === 'native_load'));
    assert.equal(firstNat.args.atMs, 45000, 'Native load starts EP2 at 45s');
    assert.equal(firstNat.args.ahead, null, 'nativeAhead withheld EP1 URL because EP1 has resume_ms > 5000');

    // Open Now playing in native mode: speed control stays hidden.
    await npage.click('#npart');
    await until(() => npage.locator('#npback15').isVisible(), 'Native Now playing -15s visible');
    assert.equal(await npage.locator('#npspeed').count(), 0, 'Native player hides browser playback speed control');

    // Simulate EP2 ending natively: EP1 must native_load with atMs=70000, and EP2 stays played=true.
    await npage.evaluate(() => window.__emitNativeEnd());
    await until(() => npage.evaluate(() => (window.__natCalls || []).filter((c) => c.cmd === 'native_load').length >= 2), 'native_load called for EP1');
    const secondNat = await npage.evaluate(() => window.__natCalls.filter((c) => c.cmd === 'native_load')[1]);
    assert.equal(secondNat.args.atMs, 70000, 'Native load resumed EP1 at 70s');
    assert.equal(natState.ep2Played, true, 'EP2 remained played=true after native advance');
    const ep2FinalCalls = natState.progressCalls.filter((c) => c.id === EP2_ID);
    assert.equal(ep2FinalCalls[ep2FinalCalls.length - 1].played, true, 'No stray played=false sent after EP2 ended');

    assert.deepEqual(nfstate.errors, [], 'Native player: zero page errors');
    await nctx.close();

    // 9. Phone 360 px and enlarged text (130%, 150%, 200%) + 412 px at 200% on Show page:
    //    Play, Shuffle, Bookmark, ⋯ stay on one row with ⋯ flush right, Subscribed >= 44 px, no sideways scroll.
    const zoomed = await chromium.launch({
      args: ['--blink-settings=textSizeAdjustEnabled=true', '--enable-blink-features=TextSizeAdjust,TextSizeAdjustImprovements'],
    });
    try {
      for (const [zw, k] of [[360, 1], [360, 1.3], [360, 1.5], [360, 2], [412, 2]]) {
        const zState = {
          showTitle: 'Analog Hours',
          author: 'Mina Reid',
          description: 'Weekly conversations on tape loops, modular patching, and field recording.',
          subscribed: true,
          ep2PosMs: 45000,
          ep2Played: false,
          ep1Played: true,
          subscribeCalls: [],
          refreshCalls: 0,
          progressCalls: [],
          showRequests: [],
          zoneCalls: [],
          zoneState: null,
        };
        const { context: zctx, page: zpage, state: zf } = await fx.create(zoomed, zw, {
          mobile: true,
          touch: true,
          zone: 'browser',
        });
        await setupPodcastRoutes(zctx, zState, { phone: true, listener: false });
        await fx.go(zpage, `/podcast/${encodeURIComponent(SHOW_ID)}`);
        await until(() => zpage.locator('#podsub').isVisible(), `${zw}px ${Math.round(k * 100)}%: show page ready`);
        if (k > 1) {
          await zpage.addStyleTag({ content: `html { -webkit-text-size-adjust: ${Math.round(k * 100)}%; text-size-adjust: ${Math.round(k * 100)}%; }` });
          await until(() => zpage.evaluate((minFont) => new Promise((resolve) => {
            requestAnimationFrame(() => {
              const el = document.querySelector('#aplay');
              resolve(!!el && parseFloat(getComputedStyle(el).fontSize) > minFont);
            });
          }), 14 * (1 + (k - 1) / 2)), `${zw}px ${Math.round(k * 100)}%: enlarged font applied`);
        }
        const zr = await zpage.evaluate(() => {
          const allBtns = [...document.querySelectorAll('#main .artist-hero .actions button')].filter((e) => getComputedStyle(e).display !== 'none');
          const playRow = allBtns.filter((e) => ['aplay', 'ashuffle', 'aheart', 'amenu'].includes(e.id)).map((e) => {
            const b = e.getBoundingClientRect();
            return { id: e.id, mid: b.top + b.height / 2, right: b.right, w: b.width, h: b.height };
          });
          const all = allBtns.map((e) => {
            const b = e.getBoundingClientRect();
            return { id: e.id, w: b.width, h: b.height };
          });
          return {
            playRow,
            all,
            font: parseFloat(getComputedStyle(document.querySelector('#aplay')).fontSize),
            over: document.documentElement.scrollWidth - window.innerWidth,
            inner: window.innerWidth,
          };
        });
        const tag = `${zw}px ${Math.round(k * 100)}%`;
        if (k > 1) assert.ok(zr.font > 14 * (1 + (k - 1) / 2), `${tag}: enlarged font took effect (${zr.font}px)`);
        const mids = zr.playRow.map((x) => x.mid);
        assert.ok(zr.playRow.length === 4 && Math.max(...mids) - Math.min(...mids) <= 2, `${tag}: Play, Shuffle, Bookmark, ⋯ on one row (${JSON.stringify(zr.playRow)})`);
        const amenu = zr.playRow.find((x) => x.id === 'amenu');
        assert.ok(amenu && Math.abs(amenu.right - (zr.inner - 14)) <= 2, `${tag}: ⋯ flush at right edge (${amenu && Math.round(amenu.right)} vs ${zr.inner - 14})`);
        assert.ok(zr.all.every((x) => x.w >= 44 && x.h >= 44), `${tag}: all action buttons >= 44px (${JSON.stringify(zr.all)})`);
        assert.ok(zr.over <= 0, `${tag}: no sideways scroll (${zr.over})`);
        assert.deepEqual(zf.errors, [], `${tag}: zero page errors`);
        await zctx.close();
      }
      // 412 px mobile viewport screenshot & layout check for Library > Podcasts (RSS form below shows).
      const p412State = {
        showTitle: 'Analog Hours',
        author: 'Mina Reid',
        description: 'Weekly conversations on tape loops, modular patching, and field recording.',
        subscribed: true,
        ep2PosMs: 45000,
        ep2Played: false,
        ep1Played: true,
        subscribeCalls: [],
        refreshCalls: 0,
        progressCalls: [],
        showRequests: [],
        zoneCalls: [],
        zoneState: null,
      };
      const { context: ctx412, page: page412, state: f412 } = await fx.create(zoomed, 412, {
        mobile: true,
        touch: true,
        zone: 'browser',
      });
      await setupPodcastRoutes(ctx412, p412State, { phone: true, listener: false });
      await fx.go(page412, '/podcasts');
      await until(() => page412.evaluate(() => /Analog Hours/.test(document.body.innerText) && !!document.querySelector('#podaddform') && !!document.querySelector('#podnew [data-podeprow]')), '412px: Library > Podcasts ready');
      const r412 = await page412.evaluate(() => {
        const subs = document.querySelector('#podsubs');
        const news = document.querySelector('#podnew');
        const form = document.querySelector('#podaddform');
        return {
          gapSubsForm: subs && form ? Math.round(form.getBoundingClientRect().top - subs.getBoundingClientRect().bottom) : -1,
          gapNewForm: news && form ? Math.round(form.getBoundingClientRect().top - news.getBoundingClientRect().bottom) : -1,
          over: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      assert.ok(r412.gapSubsForm >= 24 && r412.gapNewForm >= 24, `412px: Subscribe by RSS form sits below shows and new episodes (subs->form=${r412.gapSubsForm}px, new->form=${r412.gapNewForm}px)`);
      assert.ok(r412.over <= 0, `412px: no sideways scroll on /podcasts (${r412.over})`);
      assert.deepEqual(f412.errors, [], '412px: zero page errors on /podcasts');
      await fx.cleanCopy(page412);
      await page412.screenshot({ path: path.join(SHOTS, 'library-podcasts-412.png') });

      // In-place redraw keeps focus on Refresh; stale refresh settling after leaving /podcasts stays on /library.
      await page412.focus('#podrefbtn');
      const refBefore = p412State.refreshCalls;
      await page412.click('#podrefbtn');
      await until(() => p412State.refreshCalls === refBefore + 1 && page412.evaluate(() => !!document.querySelector('#podrefbtn') && !document.querySelector('#podrefbtn')?.disabled), '412px: in-place refresh settles');
      const focusedAfterRefresh = await page412.evaluate(() => document.activeElement?.id || '');
      assert.equal(focusedAfterRefresh, 'podrefbtn', '412px: Refresh keeps focus on #podrefbtn across redraw');

      let relRef;
      let refStarted = false;
      p412State.delayNextRefresh = {
        onStart: () => { refStarted = true; },
        wait: new Promise((r) => { relRef = r; }),
      };
      await page412.click('#podrefbtn');
      await until(() => refStarted, '412px: delayed refresh in flight');
      await page412.locator('.libnav [data-libnav="favourites"]').click();
      await until(() => page412.evaluate(() => location.pathname === '/favourites' && !!document.querySelector('.libnav [data-libnav="favourites"][aria-current="page"]')), '412px: navigated in-app to /favourites');
      await fx.landed(page412, /\/v1\/podcasts\/refresh$/, relRef);
      const stayedOnFavourites = await page412.evaluate(() => !document.querySelector('#podpage') && location.pathname === '/favourites' && !!document.querySelector('.libnav [data-libnav="favourites"][aria-current="page"]'));
      assert.equal(stayedOnFavourites, true, '412px: stale /podcasts refresh does not overwrite /favourites');

      // Settings > Music services > Podcasts (#srcpodcasts) layout, copy, and form spacing.
      await fx.go(page412, '/sources/podcasts');
      await until(() => page412.evaluate(() => !!document.querySelector('#srcpodcasts #podaddform') && !!document.querySelector('#srcpodcasts #podsubs')), '412px: Settings > Podcasts rendered');
      const srcCheck = await page412.evaluate(() => {
        const subs = document.querySelector('#srcpodcasts #podsubs');
        const news = document.querySelector('#srcpodcasts #podnew');
        const form = document.querySelector('#srcpodcasts #podaddform');
        const btns = [...document.querySelectorAll('#srcpodcasts #podaddform .btn, #srcpodcasts #podsubs [data-podunsub], #srcpodcasts #podnew .icon-btn')].map((el) => {
          const r = el.getBoundingClientRect();
          return { id: el.id || el.dataset.podunsub || el.getAttribute('aria-label'), w: Math.round(r.width), h: Math.round(r.height) };
        });
        return {
          gapSubsForm: subs && form ? Math.round(form.getBoundingClientRect().top - subs.getBoundingClientRect().bottom) : -1,
          gapNewForm: news && form ? Math.round(form.getBoundingClientRect().top - news.getBoundingClientRect().bottom) : -1,
          hasFindBtn: !!document.querySelector('#srcpodcasts #podfindbtn'),
          helpText: document.querySelector('#srcpodcasts #podaddform .set-help')?.textContent || '',
          btns,
        };
      });
      assert.ok(srcCheck.gapSubsForm >= 24 && srcCheck.gapNewForm >= 24, `412px: Settings > Podcasts RSS form below shows (subs->form=${srcCheck.gapSubsForm}px, new->form=${srcCheck.gapNewForm}px)`);
      assert.equal(srcCheck.hasFindBtn, false, '412px: Settings > Podcasts omits Find podcasts button');
      assert.equal(/search for shows/i.test(srcCheck.helpText), false, `412px: Settings helper text omits "search for shows" (${srcCheck.helpText})`);
      assert.ok(srcCheck.btns.length >= 4 && srcCheck.btns.every((b) => b.w >= 44 && b.h >= 44), `412px: Settings > Podcasts hub buttons >= 44px (${JSON.stringify(srcCheck.btns)})`);
      await ctx412.close();
    } finally {
      await zoomed.close();
    }

    console.log('ui-podcasts: all checks passed');
  } finally {
    await browser.close();
  }
})();
