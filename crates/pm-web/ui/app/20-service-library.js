  // ---- Your music on TIDAL and Qobuz, in Library (phone mode and node alike) ----
  // GET /sources/{tidal|qobuz}/library/{kind}: the songs, albums and artists the person saved on
  // the service and their playlists (as Collections), read live with their own sign-in, playable at
  // once (no import). A service that isn't connected, or doesn't answer, shows nothing: no empty
  // or greyed section. The last answer (per person) paints first, so the page doesn't jump while
  // the fresh one comes.
  const SVC_LIB = [['tidal', 'TIDAL'], ['qobuz', 'Qobuz']];
  const SVC_KINDS = [['tracks', 'Songs'], ['albums', 'Albums'], ['artists', 'Artists'], ['playlists', 'Collections']];
  const SVC_LIB_SONGS = 8;
  const SVC_LIB_TILES = 12;
  const svcLibKey = (svc) => `pm.svclib.${svc}.${(state.me && state.me.key) || 'owner'}`;
  const svcLibKept = (svc) => { try { return JSON.parse(localStorage.getItem(svcLibKey(svc)) || 'null'); } catch { return null; } };
  const svcLibHas = (lib) => !!lib && SVC_KINDS.some(([k]) => Array.isArray(lib[k]) && lib[k].length);
  // Some service has music kept from last time (a page's "nothing here yet" waits for the answer)
  const svcLibAny = () => offers('service-library') && !isOffline() && SVC_LIB.some(([svc]) => svcLibHas(svcLibKept(svc)));
  // (a song's link is its service page's, as a played song's: track:<id> is no page id)
  const svcSong = (h) => ({ ...h, artist: h.creator || '', id: npPageId(h.uri) || undefined });
  const svcTile = (h) => ({ ...h, year: h.kind === 'playlist' ? (h.downloads ? countOf(h.downloads, 'songs') : h.creator || '') : (h.year || h.creator || '') });
  const svcLibSection = (svc, name, lib) => {
    if (!svcLibHas(lib)) return `<div data-svclib="${svc}" hidden></div>`;
    const parts = SVC_KINDS.filter(([k]) => Array.isArray(lib[k]) && lib[k].length).map(([k, label]) => {
      const items = lib[k];
      const body = k === 'tracks' ? songRows(items.slice(0, SVC_LIB_SONGS).map(svcSong), { key: `svc-${svc}` }) : itemTileGrid(items.slice(0, SVC_LIB_TILES).map(svcTile), k);
      return `<div data-svckind="${k}"><div class="section-head"><h4>${label}</h4></div>${body}</div>`;
    }).join('');
    return `<section class="section" data-svclib="${svc}"><div class="section-head"><h3>Your ${esc(name)}</h3></div>${parts}</section>`;
  };
  const svcLibHtml = () => (offers('service-library') && !isOffline() ? `<div id="svclib">${SVC_LIB.map(([svc, name]) => svcLibSection(svc, name, svcLibKept(svc))).join('')}</div>` : '');
  // Focus capture/restore for service library/Home sections and active download rows so live
  // refreshes after cached paints or download updates keep the user's place.
  const focusFirstIn = (el) => {
    if (!el) return null;
    const f = [...el.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])')].find(shown);
    if (f) { f.focus({ preventScroll: true }); return f; }
    return null;
  };
  const focusSvcFallback = (root, after = null) => {
    if (!lostFocus()) return;
    if (keyedLast && after) {
      const next = [...root.querySelectorAll('[data-svclib]:not([hidden]), section.section:not([hidden])')]
        .find((s) => s !== after && (after.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING) && focusFirstIn(s));
      if (next) return;
    }
    const dln = $('#dlnothing', root);
    if (dln && shown(dln)) { focusPage(dln.querySelector('h3') || undefined); return; }
    focusPage();
  };
  const captureSvcFocus = (box) => {
    const a = document.activeElement;
    if (!a || !box.contains(a)) return null;
    const part = ((a.closest('[data-svckind]') || {}).dataset || {}).svckind || null;
    const tile = a.closest('[data-tile]');
    if (tile) return { kind: 'tile', part, svcid: tile.dataset.svcid || null, title: tile.getAttribute('title') || null, idx: Number(tile.dataset.tile) || 0, play: !!a.closest('[data-tileplay]') };
    const row = a.closest('[data-srow]');
    if (row) {
      const role = a.matches('[data-splay]') ? 'splay' : a.matches('[data-ssong]') ? 'ssong' : a.matches('[data-sfav]') ? 'sfav' : a.matches('[data-smore]') ? 'smore' : a.closest('.sub') ? 'sub' : 'row';
      return { kind: 'row', part, np: row.dataset.np || null, idx: Number(row.dataset.srow) || 0, role, href: a.matches('a[href]') ? a.getAttribute('href') : null };
    }
    return { kind: 'other', part };
  };
  const restoreSvcFocus = (root, snap) => {
    if (!snap || !lostFocus()) return false;
    const scope = (snap.part && $(`[data-svckind="${CSS.escape(snap.part)}"]`, root)) || root;
    let target = null;
    if (snap.kind === 'tile') {
      const tiles = $$('[data-tile]', scope);
      const tile = (snap.svcid && tiles.find((t) => t.dataset.svcid === snap.svcid))
        || (snap.title && tiles.find((t) => t.getAttribute('title') === snap.title))
        || tiles[Math.min(snap.idx, tiles.length - 1)];
      if (tile) target = (snap.play && $('[data-tileplay]', tile)) || tile;
    } else if (snap.kind === 'row') {
      const rows = $$('[data-srow]', scope);
      const row = (snap.np && rows.find((r) => r.dataset.np === snap.np)) || rows[Math.min(snap.idx, rows.length - 1)];
      if (row) {
        const pick = (sel) => { const el = $(sel, row); return el && shown(el) ? el : null; };
        if (snap.role === 'splay') target = pick('[data-splay]');
        else if (snap.role === 'ssong') target = pick('[data-ssong]');
        else if (snap.role === 'sfav') target = pick('[data-sfav]');
        else if (snap.role === 'smore') target = pick('[data-smore]');
        else if (snap.role === 'sub') target = (snap.href && pick(`.sub a[href="${CSS.escape(snap.href)}"]`)) || pick('.sub a');
        if (!target) target = ['[data-splay]', '[data-ssong]', '[data-smore]', '[data-sfav]'].map(pick).find(Boolean) || null;
      }
    }
    if (!target || !shown(target)) return false;
    target.focus({ preventScroll: true });
    return document.activeElement === target;
  };
  // Play an album or collection of a service at once (in the zone's turn, as every Play: a later
  // press is never replaced by an earlier one's late answer)
  const playSvcItem = async (svc, id, anchor, o = {}) => {
    { const z = onBrowser(o) ? BROWSER : zoneOf(o); const a = ownAsk(o, z); if (a !== o.ask) o = { ...o, ask: a || askQueue(z) }; } // (the press's number, before the service is read: a late answer never replaces a newer queue)
    if (!onBrowser(o) && !o.turn) return withTurn(state.zone, o, (o2) => playSvcItem(svc, id, anchor, o2));
    const zid = onBrowser(o) ? BROWSER : zoneOf(o);
    const rw = readWait(zid, o.title || '', o.turn && o.turn.signal);
    try {
      const it = await api('GET', `/sources/${svc}/items/${encodeURIComponent(id)}`, undefined, { signal: rw.signal || (o.turn && o.turn.signal) });
      const q = ((it && it.tracks) || []).filter((x) => x.url).map((x) => ({ uri: x.url, title: x.title, artist: x.artist || it.creator || '', album: it.title, duration_ms: x.duration_ms, image: it.image || null }));
      if (!q.length) { toast(`Nothing in “${(it && it.title) || o.title || 'this'}” plays here`, 'error'); return false; }
      if (!(onBrowser(o) && !lastAsked(BROWSER, o.ask))) rw.keep();
      return await playSourceItems(q, true, 'end', { ...o, shuffle: false });
    } catch (e) {
      if (!e || e.name !== 'AbortError') toast(e.message, 'error');
      return false;
    } finally {
      rw.drop();
    }
  };
  // Opens an album, artist or collection of the service; Play on a tile plays it at once
  const bindSvcLib = (box, svc, lib) => {
    const songs = (lib.tracks || []).slice(0, SVC_LIB_SONGS).map(svcSong);
    const rows = $('[data-svckind="tracks"]', box);
    if (rows) bindSongRows(rows, songs, {});
    for (const [k] of SVC_KINDS) {
      if (k === 'tracks') continue;
      const part = $(`[data-svckind="${k}"]`, box);
      if (!part) continue;
      const tiles = (lib[k] || []).slice(0, SVC_LIB_TILES);
      $$('[data-tile]', part).forEach((b) => {
        const t = tiles[Number(b.dataset.tile)];
        if (t && t.id != null) b.dataset.svcid = String(t.id);
        b.onclick = (e) => {
          if (e.target.closest('[data-tileplay]')) return;
          if (t) setView(k === 'artists' ? 'source-artist' : 'source-item', { source: svc, id: t.id });
        };
      });
      $$('[data-tileplay]', part).forEach((b) => b.onclick = async (e) => {
        e.stopPropagation();
        const t = tiles[Number(b.dataset.tileplay)];
        if (!t || k === 'artists') { if (t) setView('source-artist', { source: svc, id: t.id }); return undefined; }
        return playSvcItem(svc, t.id, b, { title: t.title });
      });
    }
  };
  // When each service was last read here: the same page drawn again soon after (My music redraws
  // while it saves) draws what was kept, and asks the service again only after a minute
  const SVC_LIB_FRESH_MS = 60000;
  const svcLibReadAt = {};
  // Every page opened (not a redraw of the same one) reads afresh
  const svcLibNav = () => { for (const k of Object.keys(svcLibReadAt)) delete svcLibReadAt[k]; };
  // Read each connected service afresh (the four kinds at once) and redraw its section; `view`:
  // the page it is drawn on (a page left meanwhile is not touched). `onDone(any)`: whether some
  // service has music now.
  const loadSvcLib = async (main, view, onDone) => {
    if (!offers('service-library') || isOffline()) { if (onDone) onDone(false); return; }
    const one = async ([svc, name]) => {
      const key = svcLibKey(svc);
      if (Date.now() - (svcLibReadAt[key] || 0) < SVC_LIB_FRESH_MS) return svcLibKept(svc);
      svcLibReadAt[key] = Date.now();
      const kinds = await Promise.all(SVC_KINDS.map(([k]) => api('GET', `/sources/${svc}/library/${k}?limit=${k === 'tracks' ? SVC_LIB_SONGS : SVC_LIB_TILES}`).then((p) => p.items || [], () => null)));
      // Not connected, or the service didn't answer at all: nothing shown, nothing kept
      if (kinds.every((x) => x === null)) {
        const old = state.view === view && $(`[data-svclib="${svc}"]`, main);
        if (old && !old.hidden) {
          const snap = captureSvcFocus(old);
          const gone = document.createElement('div'); gone.hidden = true; gone.dataset.svclib = svc; old.replaceWith(gone);
          if (snap) focusSvcFallback(main, gone);
        }
        return null;
      }
      const kept = svcLibKept(svc) || {};
      const lib = Object.fromEntries(SVC_KINDS.map(([k], i) => [k, kinds[i] === null ? (kept[k] || []) : kinds[i]]));
      // (an answer that comes after a logout, or another person's login, is not kept for them)
      if (key !== svcLibKey(svc)) return undefined;
      const same = JSON.stringify(lib) === JSON.stringify(Object.fromEntries(SVC_KINDS.map(([k]) => [k, kept[k] || []])));
      try { localStorage.setItem(key, JSON.stringify(lib)); } catch { /* a full or blocked store: drawn fresh next time */ }
      if (state.view !== view) return lib;
      // The same as the kept one, already drawn and bound: left as it is (focus stays where it is)
      if (same && $(`[data-svclib="${svc}"]:not([hidden])`, main)) return lib;
      const box = $(`[data-svclib="${svc}"]`, main);
      if (box) {
        const snap = captureSvcFocus(box);
        const fresh = document.createElement('div');
        fresh.innerHTML = svcLibSection(svc, name, lib);
        const el = fresh.firstElementChild;
        box.replaceWith(el);
        if (svcLibHas(lib)) bindSvcLib(el, svc, lib);
        if (snap) { if (!svcLibHas(lib) || !restoreSvcFocus(el, snap)) focusSvcFallback(main, el); }
      }
      return lib;
    };
    const libs = await Promise.all(SVC_LIB.map(one));
    SVC_LIB.forEach(([svc], i) => { if (libs[i] === null) { try { localStorage.removeItem(svcLibKey(svc)); } catch { /* blocked store */ } } });
    if (onDone && state.view === view) onDone(libs.some(svcLibHas));
  };
  // Draw what was kept now (bound), then read afresh
  const showSvcLib = (main, view, onDone) => {
    SVC_LIB.forEach(([svc]) => { const lib = svcLibKept(svc); const box = $(`[data-svclib="${svc}"]`, main); if (box && svcLibHas(lib)) bindSvcLib(box, svc, lib); });
    loadSvcLib(main, view, onDone);
  };
  // ---- Home rows from your own services (Home on a node and in phone mode) ----
  // "New from artists you like" (GET /sources/{svc}/library/new: albums of the artists saved on the
  // service, released lately) and your collections there (/library/playlists), both services
  // merged. A row with nothing in it is not shown (no empty or greyed row); the last answer (per
  // person) paints first. Mixes and "recently played" are left out: no endpoint answers them for
  // these sign-ins.
  // (Discover: songs in the vein of the ones you saved on TIDAL that you haven't saved, each with
  // its reason, the same all week)
  const SVC_HOME_ROWS = [['svc-new', 'New from artists you like', 'new'], ['svc-discover', 'Discover', 'discover'], ['svc-lists', 'Your collections on your services', 'playlists']];
  const svcHomeAsk = (svc, kind) => (kind === 'discover'
    ? (svc === 'tidal' ? api('GET', '/sources/tidal/discover').then((p) => (p.items || []).map((h, i) => ({ ...h, _svc: svc, _reason: (p.reasons || [])[i] || '' }))) : Promise.resolve(null))
    : api('GET', `/sources/${svc}/library/${kind}?limit=12`).then((p) => (p.items || []).map((h) => ({ ...h, _svc: svc }))));
  // A Discover song: its own page and artist (svcSong), and why it is there on a line of its own
  const svcDiscoverSongs = (items) => items.map(svcSong);
  // (opts.under: a line under the song's own, inside its text, so a narrow screen keeps the title)
  const svcWhy = (t) => (t._reason ? `<div class="sub">${esc(t._reason)}</div>` : '');
  const svcHomeKey = (k) => `pm.svchome.${k}.${(state.me && state.me.key) || 'owner'}`;
  const svcHomeKept = (k) => { try { const v = JSON.parse(localStorage.getItem(svcHomeKey(k)) || 'null'); return Array.isArray(v) ? v : null; } catch { return null; } };
  const svcListsTitle = (items) => { const names = SVC_LIB.filter(([svc]) => items.some((h) => h._svc === svc)).map(([, n]) => n); return names.length ? `Your collections on ${names.join(' and ')}` : 'Your collections on your services'; };
  const svcHomeTitle = (k, items) => (k === 'svc-lists' ? svcListsTitle(items || []) : (SVC_HOME_ROWS.find(([x]) => x === k) || [, ''])[1]);
  const svcHomeBody = (k, items) => (k === 'svc-discover' ? songRows(svcDiscoverSongs(items).slice(0, 8), { key: 'svc-discover', under: svcWhy }) : itemTileGrid(items.map(svcTile), k === 'svc-lists' ? 'playlists' : 'albums'));
  // A row with nothing kept yet is only an empty hidden place (no section, no skeleton): it becomes
  // the row when its first answer has music in it
  const svcHomeSec = (k, items = svcHomeKept(k)) => (items && items.length
    ? `<section class="section" id="h-${k}"><div class="section-head"><h3>${esc(svcHomeTitle(k, items))}</h3></div><div class="hbody">${svcHomeBody(k, items)}</div></section>`
    : `<div id="h-${k}" hidden></div>`);
  // Open an album or collection of the service; Play plays it at once
  const bindSvcHome = (box, items) => {
    if (box.id === 'h-svc-discover') { bindSongRows(box, svcDiscoverSongs(items).slice(0, 8), {}); return; }
    $$('[data-tile]', box).forEach((b) => {
      const t = items[Number(b.dataset.tile)];
      if (t && t.id != null) b.dataset.svcid = `${t._svc || ''}:${t.id}`;
      b.onclick = (e) => { if (e.target.closest('[data-tileplay]')) return; if (t) setView('source-item', { source: t._svc, id: t.id }); };
    });
    $$('[data-tileplay]', box).forEach((b) => b.onclick = (e) => {
      e.stopPropagation();
      const t = items[Number(b.dataset.tileplay)];
      return t ? playSvcItem(t._svc, t.id, b, { title: t.title }) : undefined;
    });
  };
  // The services' answers, one after the other's first (TIDAL's first, then Qobuz's, alternating)
  const interleave = (lists) => { const out = []; for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]); return out; };
  const loadSvcHome = (main, view, rows = SVC_HOME_ROWS.map(([k]) => k), done) => {
    if (!offers('service-library') || isOffline()) { if (done) done(); return; }
    const all = [];
    for (const [k, , kind] of SVC_HOME_ROWS) {
      if (!rows.includes(k)) continue;
      const el = $(`#h-${k}`, main);
      if (!el) continue;
      const kept = svcHomeKept(k);
      if (kept && kept.length) bindSvcHome(el, kept);
      const key = svcHomeKey(k);
      all.push(Promise.all(SVC_LIB.map(([svc]) => svcHomeAsk(svc, kind).catch(() => null))).then((lists) => {
        // (an answer after a logout, or another person's login, is not kept for them)
        if (key !== svcHomeKey(k)) return;
        const items = interleave(lists.filter(Boolean)).slice(0, 12);
        // The same as the kept row, already drawn and bound: left as it is (focus stays)
        const same = JSON.stringify(items) === JSON.stringify(svcHomeKept(k) || []);
        try { if (items.length) localStorage.setItem(key, JSON.stringify(items)); else localStorage.removeItem(key); } catch { /* blocked store */ }
        if (state.view !== view) return;
        const box = $(`#h-${k}`, main);
        if (!box || (same && items.length && !box.hidden)) return;
        const snap = captureSvcFocus(box);
        if (!items.length || box.tagName !== 'SECTION') {
          const t = document.createElement('div'); t.innerHTML = svcHomeSec(k, items);
          const row = t.firstElementChild; box.replaceWith(row);
          if (items.length) bindSvcHome(row, items);
          if (snap) { if (!items.length || !restoreSvcFocus(row, snap)) focusSvcFallback(main, row); }
          return;
        }
        $('h3', box).textContent = svcHomeTitle(k, items);
        $('.hbody', box).innerHTML = svcHomeBody(k, items);
        bindSvcHome(box, items);
        if (snap && !restoreSvcFocus(box, snap)) focusSvcFallback(main, box);
      }));
    }
    if (done) Promise.all(all).then(done);
  };
  // ---- Home in phone mode: your services' rows, then Pinakes' music rows the phone serves ----
  const PHONE_HOME_PUBKY = ['trending-songs', 'trending-albums', 'trending-artists', 'new'];
  const drawPhoneHome = (main) => {
    const pubky = (name) => `<section class="section" id="h-${name}" ${homeCount('f:' + name, undefined, 0) ? 'hidden' : ''}><div class="section-head"><h3>${esc(HOME_TITLES[name] || name)}</h3></div><div class="hbody"><div class="skeleton" style="height:${homeCount('h:' + name, undefined, 160)}px"></div></div></section>`;
    // With nothing to show (no service signed in here yet), one line says how to fill it, never
    // an empty page
    const none = '<div class="empty" id="h-none" hidden>' + icon('disc') + '<h3>Your music shows here</h3><p>Sign in to TIDAL or Qobuz in Settings to see your music and what people play.</p><button class="btn primary" id="h-none-go">Settings</button></div>';
    main.innerHTML = pageHead('Home', null, shuffleMineBtn()) + none + SVC_HOME_ROWS.map(([k]) => svcHomeSec(k)).join('') + PHONE_HOME_PUBKY.map(pubky).join('');
    const go = $('#h-none-go', main); if (go) go.onclick = () => setView('settings');
    bindShuffleMine(main);
    const anyShown = () => !!$('main section.section:not([hidden])', document);
    const settle = () => { const n = $('#h-none', main); if (n && state.view === 'home') n.hidden = anyShown(); };
    loadSvcHome(main, 'home', undefined, settle);
    const rows = PHONE_HOME_PUBKY.map((name) =>
      loadHomeSection(name, name.startsWith('trending') ? '7d' : null).then((sc) => {
        if (state.view !== 'home') return;
        const el = $(`#h-${name}`, main);
        if (!el) return;
        // A row that didn't answer, or has nothing playable here, is not shown
        const ok = !sc.error && sc.items && sc.items.length;
        homeCount('f:' + name, ok ? 0 : 1);
        el.hidden = !ok;
        if (!ok) return;
        $('.hbody', el).innerHTML = homeBody(sc, name, false);
        homeCount('h:' + name, $('.hbody', el).offsetHeight);
        bindHome(el, sc);
      }));
    Promise.all(rows).then(settle);
  };
  // An item of a Home row in phone mode plays from its page (the phone has no /discover/play)
  const playItemPage = async (it, anchor, o = {}) => {
    if (it.kind === 'artist') return openDiscovered(it);
    { const z = onBrowser(o) ? BROWSER : zoneOf(o); const a = ownAsk(o, z); if (a !== o.ask) o = { ...o, ask: a || askQueue(z) }; } // (the press's number, before the page is read: a late answer never replaces a newer queue)
    if (!onBrowser(o) && !o.turn) return withTurn(state.zone, o, (o2) => playItemPage(it, anchor, o2));
    const kind = it.kind === 'track' ? 'song' : it.kind;
    const zid = onBrowser(o) ? BROWSER : zoneOf(o);
    const rw = readWait(zid, it.title || '', o.turn && o.turn.signal);
    try {
      const pg = await api('GET', `/item/${kind}/${idOf(it.page || it.uri)}`, undefined, { signal: rw.signal || (o.turn && o.turn.signal) });
      if (!pg.songs || !pg.songs.length) { toast(`Nothing in “${pg.title || it.title || 'this'}” plays here`, 'error'); return false; }
      if (!(onBrowser(o) && !lastAsked(BROWSER, o.ask))) rw.keep();
      return await playSongs(pg.songs, 0, 'replace', pg.plays_from, anchor, { artist: pg.artist && pg.artist.name, album: pg.title, image: pg.image }, o);
    } catch (e) {
      if (!e || e.name !== 'AbortError') toast(e.message, 'error');
      return false;
    } finally {
      rw.drop();
    }
  };
  // ---- Shuffle my music (Home): your own songs and the songs you saved on your services ----
  // (an icon on a phone, its name beside it on a wide screen, so the title's row keeps one line)
  const shuffleMineBtn = () => `<button class="btn iconic" id="hshufmine" aria-label="Shuffle my music">${icon('shuffle')}<span class="btn-label">Shuffle my music</span></button>`;
  const SHUFFLE_OWN = 300;
  const SHUFFLE_SAVED = 50;
  // (a library bigger than what one shuffle takes: a different stretch of it each time)
  const libraryPick = async (sig) => {
    const count = (state.info && state.info.library && state.info.library.tracks) || 0;
    const after = count > SHUFFLE_OWN * 3 ? Math.floor(Math.random() * (count - SHUFFLE_OWN * 3)) : 0;
    const r = await api('GET', `/library/tracks?limit=${SHUFFLE_OWN * 3}${after ? `&after=${after}` : ''}`, undefined, sig);
    const all = r.tracks || [];
    return shuffleFrom([...all]).slice(0, SHUFFLE_OWN);
  };
  // In the zone's turn, as every Play (a second press while it gathers is taken once)
  const shuffleAllMine = async (o = {}) => {
    { const z = onBrowser(o) ? BROWSER : zoneOf(o); const a = ownAsk(o, z); if (a !== o.ask) o = { ...o, ask: a || askQueue(z) }; } // (the press's number, before the songs are gathered: a late answer never replaces a newer queue)
    if (!onBrowser(o) && !o.turn) return withTurn(state.zone, o, (o2) => shuffleAllMine(o2));
    const zid = onBrowser(o) ? BROWSER : zoneOf(o);
    const rw = readWait(zid, '', o.turn && o.turn.signal);
    const sig = { signal: rw.signal || (o.turn && o.turn.signal) };
    try {
      const own = await (phoneMode() ? api('GET', '/offline', undefined, sig).then((d) => d.tracks || []) : libraryPick(sig)).catch(() => []);
      const saved = await Promise.all(SVC_LIB.map(([svc]) => (offers('service-library') && !isOffline() ? api('GET', `/sources/${svc}/library/tracks?limit=${SHUFFLE_SAVED}`, undefined, sig).then((p) => p.items || [], () => []) : [])));
      if (sig.signal && sig.signal.aborted) throw sig.signal.why || Object.assign(new Error('Aborted'), { name: 'AbortError' });
      const q = [
        ...own.slice(0, SHUFFLE_OWN).map((t) => ({ uri: `track:${t.id}`, title: t.title, artist: (t.artists || []).map((a) => a.name).join(', ') || t.artist || '', album: (t.album && t.album.title) || '', duration_ms: t.duration_ms, image: null })),
        ...saved.flat().filter((h) => h.uri).map((h) => ({ uri: h.uri, title: h.title, artist: h.creator || '', album: '', duration_ms: h.duration_ms, image: h.image || null })),
      ];
      if (!q.length) { toast('Nothing to shuffle yet: add songs, or sign in to TIDAL or Qobuz', 'error'); return false; }
      if (!(onBrowser(o) && !lastAsked(BROWSER, o.ask))) rw.keep();
      return await playSourceItems(q, true, 'end', { ...o, shuffle: true });
    } catch (e) {
      if (!e || e.name !== 'AbortError') toast(e.message, 'error');
      return false;
    } finally {
      rw.drop();
    }
  };
  // One gathering at a time: a second press while it gathers, on the same zone with nothing asked
  // there since, is the same one (the button keeps its spinner until the music starts); after a
  // newer Play, or on another zone, it is a press of its own (the first one's songs then start
  // nothing: its number is no longer the last)
  let shufMineRun = null;
  const shuffleMineOnce = () => {
    const zid = isBrowser() ? BROWSER : state.zone;
    if (shufMineRun && shufMineRun.zid === zid && lastAsked(zid, shufMineRun.ask)) return shufMineRun.run;
    const me = { zid, ask: askQueue(zid), run: null };
    me.run = shuffleAllMine({ ask: me.ask }).finally(() => { if (shufMineRun === me) shufMineRun = null; });
    shufMineRun = me;
    return me.run;
  };
  const bindShuffleMine = (main) => { const b = $('#hshufmine', main); if (b) b.onclick = () => shuffleMineOnce(); };
  // ---- Download from TIDAL and Qobuz as files (phone mode: into this phone's songs; a node: into
  // its library, the owner's) ----
  // Only what the service sends unencrypted is saved (the server refuses the rest).
  const svcDlOk = () => !isOffline() && offers('service-downloads') && isOwner();
  // A TIDAL or Qobuz song's queue address, or a page link of one, as `{svc, id}` (`track:1`,
  // `album:2`, `playlist:…`)
  const svcRefOf = (u) => {
    if (!u) return null;
    let m = /^(tidal|qobuz):track:([A-Za-z0-9]+)$/.exec(u);
    if (m) return { svc: m[1], id: `track:${m[2]}` };
    m = /^https:\/\/(?:listen\.|www\.)?tidal\.com\/(?:browse\/)?(track|album|playlist)\/([A-Za-z0-9-]+)/.exec(u);
    if (m) return { svc: 'tidal', id: `${m[1]}:${m[2]}` };
    m = /^https:\/\/(?:open|play)\.qobuz\.com\/(track|album|playlist)\/([A-Za-z0-9]+)/.exec(u);
    if (m) return { svc: 'qobuz', id: `${m[1]}:${m[2]}` };
    return null;
  };
  const svcDlJobsSeen = new Set();
  const svcDlCancelling = new Set();
  let svcDlWatch = null;
  let svcDlGen = 0;
  let svcDlHadDone = false;
  const applySvcDlJobs = (jobs) => {
    for (const j of jobs) {
      if (!svcDlJobsSeen.has(j.id) || !['done', 'failed', 'cancelled'].includes(j.state)) continue;
      svcDlJobsSeen.delete(j.id);
      if (j.state === 'done') { if (phoneMode() && state.view === 'downloads') svcDlHadDone = true; toast(`Downloaded “${j.title}”: ${countOf(j.done, 'songs')}${j.failed ? `, ${j.failed} could not be` : ''}`); }
      else if (j.state === 'failed') toast(`“${j.title}” could not be downloaded${j.error ? `: ${j.error}` : ''}`, 'error');
    }
  };
  const settleSvcDlWatch = (jobs) => {
    if (jobs.some((j) => j.state === 'running' || j.state === 'queued')) return;
    if (svcDlWatch) { clearInterval(svcDlWatch); svcDlWatch = null; }
    const hadDone = svcDlHadDone; svcDlHadDone = false;
    if (hadDone && phoneMode() && state.view === 'downloads') Promise.resolve(render()).then(() => { if (keyedLast && lostFocus()) focusPage(); });
  };
  const refreshSvcDl = async (focusOpts = {}) => {
    const g = ++svcDlGen;
    let jobs;
    try { jobs = await api('GET', '/sources/downloads'); } catch { return false; }
    applySvcDlJobs(jobs);
    if (g !== svcDlGen) return true;
    const box = $('#svcdl');
    if (box) updateSvcDl(box, jobs, focusOpts);
    settleSvcDlWatch(jobs);
    return true;
  };
  // While a download runs: say when each one ends, and keep a page's list of them fresh
  const watchSvcDl = () => {
    if (svcDlWatch) return;
    svcDlWatch = setInterval(async () => {
      const g = svcDlGen;
      let jobs;
      try { jobs = await api('GET', '/sources/downloads'); } catch { return; }
      applySvcDlJobs(jobs);
      if (g !== svcDlGen) return;
      const box = $('#svcdl');
      if (box) updateSvcDl(box, jobs);
      settleSvcDlWatch(jobs);
    }, 2000);
  };
  const svcDownload = async (ref, title) => {
    toast(`Starting the download of “${title || 'this'}”…`, 'wait');
    try {
      const j = await api('POST', `/sources/${ref.svc}/downloads`, { id: ref.id });
      svcDlJobsSeen.add(j.id);
      toast(`Downloading “${title || j.title}” (${countOf(j.total, 'songs')}) ${phoneMode() ? 'to this phone' : 'into your library'}`);
      if ($('#svcdl')) await refreshSvcDl();
      watchSvcDl();
    } catch (e) { toast(e.message, 'error'); }
  };
  const svcDlItems = (ref, title) => (ref && svcDlOk() ? [{ label: phoneMode() ? 'Download to this phone' : 'Download to your library', icon: 'download', run: () => svcDownload(ref, title) }] : []);
  // The downloads under way, on My songs (phone) and My music (node)
  const svcDlListHtml = (jobs) => {
    const live = (jobs || []).filter((j) => j.state === 'running' || j.state === 'queued');
    if (!live.length) return '';
    return `<section class="section"><div class="section-head"><h3>Downloading</h3></div><div class="list">${live.map((j) => {
      const busy = svcDlCancelling.has(j.id);
      return `<div class="list-row" data-svcdljob="${esc(j.id)}"><div class="grow"><div class="name">${esc(j.title)}</div><div class="sub" aria-live="polite">${esc(svcDlLine(j))}</div></div><button class="btn sm ghost${busy ? ' is-busy is-spinning' : ''}" data-svcdlcancel="${esc(j.id)}"${busy ? ' aria-busy="true" aria-disabled="true"' : ''} aria-label="Cancel the download of “${esc(j.title)}”">Cancel</button></div>`;
    }).join('')}</div></section>`;
  };
  const svcDlLine = (j) => (j.state === 'queued' ? 'Waiting' : `${j.done} of ${countOf(j.total, 'songs')}${j.current ? ` · ${j.current}` : ''}`);
  // The list as it is now: rows that stay keep their element (a focused Cancel keeps the focus,
  // only their progress line changes); a row that comes or goes redraws the list while keeping
  // focus on the same download, advancing to a neighbour, or falling back cleanly.
  const updateSvcDl = (box, jobs, focusOpts = {}) => {
    const live = (jobs || []).filter((j) => j.state === 'running' || j.state === 'queued');
    const ids = live.map((j) => j.id).join(',');
    if (box.dataset.ids === ids && ids) {
      for (const j of live) { const row = $(`[data-svcdljob="${CSS.escape(j.id)}"] .sub`, box); if (row && row.textContent !== svcDlLine(j)) row.textContent = svcDlLine(j); }
      return;
    }
    const active = document.activeElement;
    const focusInBox = !!(active && box.contains(active));
    const prevBtns = $$('[data-svcdlcancel]', box);
    const activeBtn = focusInBox && active.closest('[data-svcdlcancel]');
    const activeId = (activeBtn && activeBtn.dataset.svcdlcancel) || focusOpts.hadId || null;
    const prevIdx = activeBtn ? prevBtns.indexOf(activeBtn) : (focusOpts.prevIdx ?? -1);
    box.dataset.ids = ids;
    box.innerHTML = svcDlListHtml(jobs);
    bindSvcDlList(box);
    if (!focusInBox && !(focusOpts.hadId && lostFocus())) return;
    if (live.length) {
      const same = activeId && $(`[data-svcdlcancel="${CSS.escape(activeId)}"]`, box);
      if (same) { same.focus({ preventScroll: true }); return; }
      if (keyedLast) {
        const nextBtns = $$('[data-svcdlcancel]', box);
        const next = nextBtns[Math.min(Math.max(prevIdx, 0), nextBtns.length - 1)];
        if (next) { next.focus({ preventScroll: true }); return; }
      }
    }
    focusSvcFallback(main, box);
  };
  const bindSvcDlList = (box) => $$('[data-svcdlcancel]', box).forEach((b) => b.onclick = (e) => {
    const id = b.dataset.svcdlcancel;
    if (svcDlCancelling.has(id)) { e.preventDefault(); e.stopPropagation(); return false; }
    return (async () => {
      const curBox = $('#svcdl') || box;
      const had = curBox.contains(document.activeElement);
      const prevIdx = $$('[data-svcdlcancel]', curBox).indexOf(b);
      const view = state.view; const gen = navGen;
      let acted = false; const markActed = () => { acted = true; };
      if (had) for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, markActed, { capture: true, passive: true, signal: navCtl.signal });
      svcDlCancelling.add(id);
      svcDlGen++;
      let ok = false;
      try {
        await api('DELETE', `/sources/downloads/${encodeURIComponent(id)}`);
        ok = true;
        svcDlJobsSeen.delete(id);
        toast('Download cancelled');
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        svcDlCancelling.delete(id);
      }
      try {
        if (!ok) {
          const retryBtn = $(`[data-svcdlcancel="${CSS.escape(id)}"]`, $('#svcdl') || box);
          if (retryBtn && retryBtn !== b) {
            retryBtn.classList.remove('is-busy', 'is-spinning');
            retryBtn.removeAttribute('aria-busy');
            retryBtn.removeAttribute('aria-disabled');
          }
          if (gen === navGen && state.view === view && had && !acted && retryBtn && (lostFocus() || retryBtn.closest('#svcdl')?.contains(document.activeElement))) {
            retryBtn.focus({ preventScroll: true });
          }
          return;
        }
        if (gen !== navGen || state.view !== view) { if ($('#svcdl')) await refreshSvcDl({}); return; }
        const focusOpts = had && !acted ? { hadId: id, prevIdx } : {};
        const refreshed = await refreshSvcDl(focusOpts);
        if (!refreshed) {
          const liveBox = $('#svcdl');
          const row = liveBox && $(`[data-svcdljob="${CSS.escape(id)}"]`, liveBox);
          if (row) {
            const curBtns = $$('[data-svcdlcancel]', liveBox);
            const idx = curBtns.findIndex((x) => x.dataset.svcdlcancel === id);
            const remaining = curBtns.filter((x) => x.dataset.svcdlcancel !== id);
            if (!remaining.length) {
              liveBox.dataset.ids = ''; liveBox.innerHTML = '';
              if (had && !acted) focusSvcFallback(main, liveBox);
            } else {
              row.remove();
              liveBox.dataset.ids = remaining.map((x) => x.dataset.svcdlcancel).join(',');
              if (had && !acted && keyedLast) remaining[Math.min(Math.max(idx, 0), remaining.length - 1)].focus({ preventScroll: true });
              else if (had && !acted) focusSvcFallback(main, liveBox);
            }
          }
        }
      } finally {
        if (had) for (const ev of ['pointerdown', 'keydown']) document.removeEventListener(ev, markActed, { capture: true });
      }
    })();
  });
  const svcDlBox = () => (svcDlOk() ? '<div id="svcdl"></div>' : '');
  const showSvcDl = (main) => {
    svcDlHadDone = false;
    const box = $('#svcdl', main);
    if (!box) return;
    const g = ++svcDlGen;
    api('GET', '/sources/downloads').then((jobs) => {
      if (g !== svcDlGen || !box.isConnected) return;
      updateSvcDl(box, jobs);
      if (jobs.some((j) => j.state === 'running' || j.state === 'queued')) {
        jobs.filter((j) => j.state === 'running' || j.state === 'queued').forEach((j) => svcDlJobsSeen.add(j.id));
        watchSvcDl();
      }
    }, () => {});
  };

