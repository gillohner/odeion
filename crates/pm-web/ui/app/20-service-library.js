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
  const svcSong = (h) => ({ ...h, artist: h.creator || '', album: h.album || '', album_id: h.album_id || (h.album_url ? idOf(h.album_url) : null) || (h.library_album_id != null ? 'lib-' + h.library_album_id : null), id: npPageId(h.uri) || undefined });
  const svcTile = (h) => ({
    ...h,
    year: h.kind === 'playlist'
      ? (h.downloads ? countOf(h.downloads, 'songs') : h.creator || '')
      : h.kind === 'artist'
        ? (h.creator || h.year || '')
        : [h.creator || h.artist, h.year].filter(Boolean).join(' · '),
  });
  const svcLibSection = (svc, name, lib) => {
    if (!svcLibHas(lib)) return `<div data-svclib="${svc}" hidden></div>`;
    const parts = SVC_KINDS.filter(([k]) => Array.isArray(lib[k]) && lib[k].length).map(([k, label]) => {
      const items = lib[k];
      const body = k === 'tracks' ? songRows(items.slice(0, SVC_LIB_SONGS).map(svcSong), { key: `svc-${svc}`, numbers: 'index' }) : itemTileGrid(items.slice(0, SVC_LIB_TILES).map(svcTile), k);
      return `<div data-svckind="${k}"><div class="section-head"><h4>${label}</h4></div>${body}</div>`;
    }).join('');
    return `<section class="section" data-svclib="${svc}"><div class="section-head"><h3>Your ${esc(name)}</h3></div>${parts}</section>`;
  };
  const svcLibHtml = () => (offers('service-library') && !isOffline() ? `<div id="svclib">${SVC_LIB.map(([svc, name]) => svcLibSection(svc, name, svcLibKept(svc))).join('')}</div>` : '');
  // These sections and the downloads under way are drawn again by themselves when a fresh answer comes.
  // The keyboard's place goes to the same control of the same song, album or download; when that is
  // gone, to a heading: never to another song's Play or heart, which a key pressed just then would use
  const focusSvcFallback = (root, el = null) => {
    if (!lostFocus()) return;
    const head = (sec) => { const h = $('h3, h4', sec); return h && shown(h) ? h : null; };
    const after = el ? [...root.querySelectorAll('[data-svclib]:not([hidden]), section.section:not([hidden]), #dlnothing')].filter((sec) => sec !== el && (el.compareDocumentPosition(sec) & Node.DOCUMENT_POSITION_FOLLOWING)) : [];
    const next = el && [el, ...after].map(head).find(Boolean);
    focusPage(next || undefined);
  };
  const captureSvcFocus = (box) => {
    const a = document.activeElement;
    if (!a || !box.contains(a)) return null;
    const part = ((a.closest('[data-svckind]') || {}).dataset || {}).svckind || null;
    const tile = a.closest('[data-tile]');
    if (tile) return { kind: 'tile', part, svcid: tile.dataset.svcid || null, play: !!a.closest('[data-tileplay]') };
    const row = a.closest('[data-srow]');
    if (row) {
      const role = a.matches('[data-splay]') ? 'splay' : a.matches('[data-ssong]') ? 'ssong' : a.matches('[data-sfav]') ? 'sfav' : a.matches('[data-smore]') ? 'smore' : a.closest('.sub') ? 'sub' : 'row';
      return { kind: 'row', part, np: row.dataset.np || null, role, href: a.matches('a[href]') ? a.getAttribute('href') : null };
    }
    return { kind: 'other', part };
  };
  const restoreSvcFocus = (root, snap) => {
    if (!snap || !lostFocus()) return false;
    const scope = (snap.part && $(`[data-svckind="${CSS.escape(snap.part)}"]`, root)) || root;
    let target = null;
    if (snap.kind === 'tile') {
      const tiles = $$('[data-tile]', scope);
      const tile = snap.svcid ? tiles.find((t) => t.dataset.svcid === snap.svcid) : null;
      if (tile) target = (snap.play && $('[data-tileplay]', tile)) || tile;
    } else if (snap.kind === 'row') {
      const rows = $$('[data-srow]', scope);
      const row = snap.np ? rows.find((r) => r.dataset.np === snap.np) : null;
      if (row) {
        const pick = (sel) => { const el = $(sel, row); return el && shown(el) ? el : null; };
        if (snap.role === 'splay') target = pick('[data-splay]');
        else if (snap.role === 'ssong') target = pick('[data-ssong]');
        else if (snap.role === 'sfav') target = pick('[data-sfav]');
        else if (snap.role === 'smore') target = pick('[data-smore]');
        else if (snap.role === 'sub') target = (snap.href && pick(`.sub a[href="${CSS.escape(snap.href)}"]`)) || pick('.sub a');
        if (!target) target = ['[data-ssong]', '[data-smore]'].map(pick).find(Boolean) || null;
      }
    }
    if (!target || !shown(target)) return false;
    target.focus({ preventScroll: true });
    return document.activeElement === target;
  };
  // A press on This browser goes there also when another zone is picked while its songs are read
  // (no waiting on an earlier press's songs, as in a zone's turn: the newer press is the last word)
  const hereTurn = () => ({ zid: BROWSER, open: true, signal: null });
  // (a press that a newer one on This browser replaced says nothing when its read fails)
  const passedOver = (o) => onBrowser(o) && !lastAsked(BROWSER, o.ask);
  // Play an album or collection of a service at once (in the zone's turn, as every Play: a later
  // press is never replaced by an earlier one's late answer)
  const playSvcItem = async (svc, id, anchor, o = {}) => {
    { const z = onBrowser(o) ? BROWSER : zoneOf(o); const a = ownAsk(o, z); if (a !== o.ask) o = { ...o, ask: a || askQueue(z) }; } // (the press's number, before the service is read: a late answer never replaces a newer queue)
    if (!o.turn) { if (!isBrowser()) return withTurn(state.zone, o, (o2) => playSvcItem(svc, id, anchor, o2)); o = { ...o, turn: hereTurn() }; }
    const rw = readWait(zoneOf(o), o.title || '', o.turn && o.turn.signal);
    try {
      const it = await api('GET', `/sources/${svc}/items/${encodeURIComponent(id)}`, undefined, { signal: rw.signal || (o.turn && o.turn.signal) });
      if (passedOver(o)) return false;
      const isAlbum = String(id).startsWith('album:') || (!/^(playlist|mix|track):/.test(String(id)) && svc !== 'radio');
      const albumId = isAlbum && it && it.url ? idOf(it.url) : null;
      const q = ((it && it.tracks) || []).filter((x) => x.url).map((x) => ({ uri: x.url, title: x.title, artist: x.artist || it.creator || '', album: x.album || (isAlbum ? it.title : ''), album_id: (x.album_url ? idOf(x.album_url) : null) || albumId, duration_ms: x.duration_ms, image: x.image || it.image || null }));
      if (!q.length) { toast(`Nothing in “${(it && it.title) || o.title || 'this'}” plays here`, 'error'); return false; }
      rw.keep();
      return await playSourceItems(q, true, 'end', { ...o, shuffle: false });
    } catch (e) {
      if ((!e || e.name !== 'AbortError') && !passedOver(o)) toast(e.message, 'error');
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
    if (!(phoneMode() || can('own_play') || can('owner_music')) || !offers('service-library') || isOffline()) { if (onDone) onDone(false); return; }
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
  // (Suggested on TIDAL: songs in the vein of the ones you saved on TIDAL that you haven't saved,
  // each with its reason, the same all week)
  const SVC_HOME_ROWS = [
    ['svc-new', 'New from artists you like', 'new'],
    ['svc-discover', 'Suggested on TIDAL', 'discover'],
    ['svc-lists', 'Your collections on your services', 'playlists'],
    ['svc-albums', 'Your albums on your services', 'albums'],
  ];
  const svcHomeAsk = (svc, kind) => (kind === 'discover'
    ? (svc === 'tidal' ? api('GET', '/sources/tidal/discover').then((p) => (p.items || []).map((h, i) => ({ ...h, _svc: svc, _reason: (p.reasons || [])[i] || '' }))) : Promise.resolve(null))
    : api('GET', `/sources/${svc}/library/${kind}?limit=12`).then((p) => (p.items || []).map((h) => ({ ...h, _svc: svc }))));
  // A Discover song: its own page and artist (svcSong), and why it is there on a line of its own
  const svcDiscoverSongs = (items) => items.map(svcSong);
  // (opts.under: a line under the song's own, inside its text, so a narrow screen keeps the title)
  const svcWhy = (t) => (t._reason ? `<div class="sub">${esc(t._reason)}</div>` : '');
  const svcHomeKey = (k, prefix = 'h-') => `pm.svchome.${k === 'svc-new' && prefix === 'ex-' ? 'svc-new-disc' : k}.${(state.me && state.me.key) || 'owner'}`;
  const svcHomeKept = (k, prefix = 'h-') => { try { const v = JSON.parse(localStorage.getItem(svcHomeKey(k, prefix)) || 'null'); return Array.isArray(v) ? v : null; } catch { return null; } };
  const svcNamedTitle = (prefix, fallback, items) => {
    const names = SVC_LIB.filter(([svc]) => (items || []).some((h) => h._svc === svc)).map(([, n]) => n);
    return names.length ? `${prefix} ${names.join(' and ')}` : fallback;
  };
  const svcHomeTitle = (k, items) => (
    k === 'svc-lists' ? svcNamedTitle('Your collections on', 'Your collections on your services', items)
      : k === 'svc-albums' ? svcNamedTitle('Your albums on', 'Your albums on your services', items)
        : (SVC_HOME_ROWS.find(([x]) => x === k) || [, ''])[1]
  );
  const svcHomeBody = (k, items) => (k === 'svc-discover' ? songRows(svcDiscoverSongs(items).slice(0, 8), { key: 'svc-discover', numbers: 'index', under: svcWhy }) : itemTileGrid(items.map(svcTile), k === 'svc-lists' ? 'playlists' : 'albums'));
  const svcSecId = (k, prefix = 'h-') => `${prefix}${k}`;
  // A row with nothing kept yet is only an empty hidden place (no section, no skeleton): it becomes
  // the row when its first answer has music in it
  const svcHomeSec = (k, items = svcHomeKept(k), prefix = 'h-') => (items && items.length
    ? `<section class="section" id="${svcSecId(k, prefix)}"><div class="section-head"><h3>${esc(svcHomeTitle(k, items))}</h3></div><div class="hbody">${svcHomeBody(k, items)}</div></section>`
    : `<div id="${svcSecId(k, prefix)}" hidden></div>`);
  // Open an item of the node library, service library or catalogue; Play plays it at once
  const bindMixedHomeTiles = (box, items, defaultKind = 'album') => {
    const kindOf = (t) => (t && t.kind === 'track' ? 'song' : ((t && t.kind) || defaultKind));
    $$('[data-tile]', box).forEach((b) => {
      const t = items[Number(b.dataset.tile)];
      if (t && t._svc && t.id != null) b.dataset.svcid = `${t._svc}:${t.id}`;
      b.onclick = (e) => {
        if (e.target.closest('[data-tileplay]')) return;
        if (!t) return;
        if (t._mb) return setView('item', { kind: t.kind || 'album', id: `mb-${t.mbid}` });
        if (t._svc) return setView('source-item', { source: t._svc, id: t.id });
        if (t.id) return setView('item', { kind: kindOf(t), id: t.id });
        if (t.uri || t.page) return openDiscovered({ kind: t.kind || defaultKind, uri: t.uri, page: t.page, title: t.title, artist: t.artist });
      };
    });
    $$('[data-tileplay]', box).forEach((b) => b.onclick = (e) => {
      e.stopPropagation();
      const t = items[Number(b.dataset.tileplay)];
      if (!t) return undefined;
      if (t._mb) return discoverPlay({ uri: t.uri, title: t.title, artist: t.artist, kind: t.kind || 'album', image: t.image }, null, b);
      if (t._svc) return playSvcItem(t._svc, t.id, b, { title: t.title });
      if (t.id) {
        const k = kindOf(t);
        return readAndPlay(t.title || '', (signal) => api('GET', `/item/${k}/${encodeURIComponent(t.id)}`, undefined, signal ? { signal } : {}), (pg, ask, turn, gen) => playSongs(pg.songs, 0, 'replace', pg.plays_from, b, { artist: pg.artist && pg.artist.name, album: pg.title, image: pg.image }, { ask, gen, ...(turn ? { turn } : {}) }));
      }
      if (t.playable || t.uri) return playSongs([{ title: t.title, artist: t.artist || '', album: t.album || '', uri: t.playable || t.uri, image: t.image || null, duration_ms: t.duration_ms || null }], 0, 'replace', null, b);
      return undefined;
    });
  };
  const bindSvcHome = (box, items) => {
    if (box.id.endsWith('svc-discover')) { bindSongRows(box, svcDiscoverSongs(items).slice(0, 8), {}); return; }
    bindMixedHomeTiles(box, items, 'album');
  };
  const filterNewSvcItems = (k, items) => {
    if (k === 'svc-discover') return items.filter((h) => !isKnownOrBookmarkedTrack(h));
    if (k === 'svc-new') return items.filter((h) => !isKnownOrSavedAlbum(h));
    return items;
  };
  const mergeNodeNewReleases = (svcItems, nr) => {
    if (!nr || !Array.isArray(nr.releases) && !Array.isArray(nr.items)) return svcItems;
    const raw = nr.items || nr.releases || [];
    const seen = new Set(svcItems.map((h) => `${(h.creator || h.artist || '').toLowerCase()}|${(h.title || '').toLowerCase()}`));
    const extra = raw.filter((r) => !r.in_library && !isKnownOrSavedAlbum(r) && !seen.has(`${(r.artist || '').toLowerCase()}|${(r.title || '').toLowerCase()}`)).slice(0, 6).map((r) => ({
      _mb: true,
      kind: 'album',
      mbid: r.release_group_mbid || r.mbid,
      id: r.release_group_mbid || r.mbid,
      uri: r.url || r.uri || (r.release_group_mbid ? `https://musicbrainz.org/release-group/${r.release_group_mbid}` : ''),
      title: r.title,
      creator: r.artist,
      artist: r.artist,
      year: (r.first_release_date || r.date || '').slice(0, 4),
      image: r.image || ((r.release_group_mbid || r.mbid) ? `https://coverartarchive.org/release-group/${r.release_group_mbid || r.mbid}/front-250` : null),
    }));
    return extra.length ? interleave([svcItems, extra]) : svcItems;
  };
  // The services' answers, one after the other's first (TIDAL's first, then Qobuz's, alternating)
  const interleave = (lists) => { const out = []; for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]); return out; };
  const loadSvcHome = (main, view, rows = SVC_HOME_ROWS.map(([k]) => k), done, prefix = 'h-', waitFor) => {
    if (!(phoneMode() || can('own_play') || can('owner_music')) || !offers('service-library') || isOffline()) {
      for (const k of rows) { const box = $(`#${svcSecId(k, prefix)}`, main); if (box && !box.hidden) box.remove(); }
      if (done) done();
      return;
    }
    const all = [];
    let resolveAlbums = null;
    const albumsDone = rows.includes('svc-albums') ? new Promise((res) => { resolveAlbums = res; }) : Promise.resolve();
    for (const [k, , kind] of SVC_HOME_ROWS) {
      if (!rows.includes(k)) continue;
      const el = $(`#${svcSecId(k, prefix)}`, main);
      if (!el) { if (k === 'svc-albums' && resolveAlbums) resolveAlbums(); continue; }
      const kept = filterNewSvcItems(k, svcHomeKept(k, prefix) || []);
      if (kept.length) bindSvcHome(el, kept);
      const key = svcHomeKey(k, prefix);
      const nrAsk = (k === 'svc-new' && prefix === 'ex-' && !phoneMode() && offers('library')) ? api('GET', '/library/new-releases').catch(() => null) : Promise.resolve(null);
      const wait = (k === 'svc-new' || k === 'svc-discover')
        ? Promise.all([waitFor || Promise.resolve(), k === 'svc-new' ? albumsDone : Promise.resolve()])
        : Promise.resolve();
      all.push(Promise.all([Promise.all(SVC_LIB.map(([svc]) => svcHomeAsk(svc, kind).catch(() => null))), nrAsk, wait]).then(([lists, nr]) => {
        // (an answer after a logout, or another person's login, is not kept for them)
        if (key !== svcHomeKey(k, prefix)) return;
        let items = filterNewSvcItems(k, interleave(lists.filter(Boolean)));
        if (k === 'svc-new' && prefix === 'ex-') items = mergeNodeNewReleases(items, nr);
        items = items.slice(0, 12);
        // The same as the kept row, already drawn and bound: left as it is (focus stays)
        const same = JSON.stringify(items) === JSON.stringify(svcHomeKept(k, prefix) || []);
        try { if (items.length) localStorage.setItem(key, JSON.stringify(items)); else localStorage.removeItem(key); } catch { /* blocked store */ }
        if (state.view !== view) return;
        const box = $(`#${svcSecId(k, prefix)}`, main);
        if (!box || (same && items.length && !box.hidden)) return;
        const snap = captureSvcFocus(box);
        if (!items.length || box.tagName !== 'SECTION') {
          const t = document.createElement('div'); t.innerHTML = svcHomeSec(k, items, prefix);
          const row = t.firstElementChild; box.replaceWith(row);
          if (items.length) bindSvcHome(row, items);
          if (snap) { if (!items.length || !restoreSvcFocus(row, snap)) focusSvcFallback(main, row); }
          return;
        }
        $('h3', box).textContent = svcHomeTitle(k, items);
        $('.hbody', box).innerHTML = svcHomeBody(k, items);
        bindSvcHome(box, items);
        if (snap && !restoreSvcFocus(box, snap)) focusSvcFallback(main, box);
      }).finally(() => { if (k === 'svc-albums' && resolveAlbums) resolveAlbums(); }));
    }
    if (done) Promise.all(all).then(done, done);
  };
  // Service bookmarks kept cached for Home's Recently added
  const loadSvcRecentBookmarks = (onReady) => {
    if (!(phoneMode() || can('own_play') || can('owner_music')) || !offers('service-library') || isOffline()) return Promise.resolve([]);
    const cached = svcHomeKept('svc-tracks') || [];
    const key = svcHomeKey('svc-tracks');
    return Promise.all(SVC_LIB.map(([svc]) => svcHomeAsk(svc, 'tracks').catch(() => null))).then((lists) => {
      if (key !== svcHomeKey('svc-tracks')) return cached;
      const items = interleave(lists.filter(Boolean)).slice(0, 12);
      try { if (items.length) localStorage.setItem(key, JSON.stringify(items)); else localStorage.removeItem(key); } catch { /* blocked store */ }
      if (onReady) onReady(items);
      return items;
    });
  };
  // An item in phone mode plays from its page (the phone has no /discover/play); an artist's with `play`,
  // which has songs of the releases when the service gives no top songs. An item of a site this phone
  // doesn't play opens there from its cover's Play; `tell` (a song's row, a page's Play): that is said, and
  // the site is offered
  const playItemPage = async (it, anchor, o = {}) => {
    const shared = sharedOf(it);
    if (shared) return playSharedCollection(shared, it, anchor, o);
    if (webOnly(it)) {
      const site = o.tell && webUrl(it.page || it.uri);
      if (site) {
        toast(`${it.title ? `“${it.title}”` : 'This'} doesn’t play on your services`, 'error', { label: `Open on ${siteName(new URL(site).hostname)}`, run: () => openWeb(site) });
        return false;
      }
      const u = o.how !== 'next' && o.how !== 'end' && webUrl(it.page || it.uri);
      if (u) { openWeb(u); return true; }
      toast('Nothing here plays on your services', 'error');
      return false;
    }
    { const z = onBrowser(o) ? BROWSER : zoneOf(o); const a = ownAsk(o, z); if (a !== o.ask) o = { ...o, ask: a || askQueue(z, o.how === 'next' || o.how === 'end') }; } // (the press's number, before the page is read: a late answer never replaces a newer queue)
    if (!o.turn) { if (!isBrowser()) return withTurn(state.zone, o, (o2) => playItemPage(it, anchor, o2)); o = { ...o, turn: hereTurn() }; }
    const targetUri = libraryItemUri(it) || it.page || it.uri;
    const kind = linkSeg(it.kind, targetUri);
    const artist = kind === 'artist';
    // (an add starts nothing: only the time limit, and the bar keeps the song that plays)
    const rw = readWait(zoneOf(o), o.shuffle ? '' : it.title || '', o.turn && o.turn.signal, 20, o.how === 'next' || o.how === 'end');
    const late = () => o.how !== 'next' && o.how !== 'end' && passedOver(o);
    try {
      const pg = await api('GET', `/item/${kind}/${itemPageId(targetUri)}${artist ? '?play=1' : ''}`, undefined, { signal: rw.signal || (o.turn && o.turn.signal) });
      if (late()) return false;
      if (!pg.songs || !pg.songs.length) {
        const msg = artist
          ? `Nothing by ${pg.title || it.title || 'this artist'} plays on ${pg.source || 'your services'} here`
          : kind === 'song'
            ? (pg.unavailable || `“${pg.title || it.title || 'This song'}” doesn’t play on your services`)
            : `Nothing in “${pg.title || it.title || 'this'}” plays here`;
        const site = kind === 'song' && (webUrl(it.page) || webUrl(it.uri) || webUrl(pg.link) || webUrl(pg.uri));
        toast(msg, 'error', site ? { label: `Open on ${siteName(new URL(site).hostname)}`, run: () => openWeb(site) } : undefined);
        return false;
      }
      if (!passedOver(o)) rw.keep();
      const { fromSelect: _fromSelect, leftOut: _leftOut, row: _row, ...subOpt } = o;
      return await playSongs(pg.songs, 0, o.how || 'replace', pg.plays_from, anchor, artist ? { artist: pg.title, image: pg.image } : { artist: pg.artist && pg.artist.name, album: pg.title, image: pg.image }, subOpt);
    } catch (e) {
      if ((!e || e.name !== 'AbortError') && !late()) toast(e.message, 'error');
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
  const SHUFFLE_WAIT = 12000;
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
    if (!o.turn) { if (!isBrowser()) return withTurn(state.zone, o, (o2) => shuffleAllMine(o2)); o = { ...o, turn: hereTurn() }; }
    const rw = readWait(zoneOf(o), '', o.turn && o.turn.signal);
    const sig = { signal: rw.signal || (o.turn && o.turn.signal) };
    try {
      const own = await (phoneMode() ? api('GET', '/offline', undefined, sig).then((d) => d.tracks || []) : libraryPick(sig)).catch(() => []);
      rw.read();
      // (a service that is slow is left out after a while: the others' songs and your own play)
      let late = false;
      const inTime = (read) => { let t; return Promise.race([read, new Promise((res) => { t = setTimeout(() => { late = true; res([]); }, SHUFFLE_WAIT); })]).finally(() => clearTimeout(t)); };
      const saved = await Promise.all(SVC_LIB.map(([svc]) => (offers('service-library') && !isOffline() ? inTime(api('GET', `/sources/${svc}/library/tracks?limit=${SHUFFLE_SAVED}`, undefined, sig).then((p) => p.items || [], () => [])) : [])));
      if (sig.signal && sig.signal.aborted) throw sig.signal.why || Object.assign(new Error('Aborted'), { name: 'AbortError' });
      if (passedOver(o)) return false;
      const q = [
        ...own.slice(0, SHUFFLE_OWN).map((t) => ({ uri: `track:${t.id}`, title: t.title, artist: (t.artists || []).map((a) => a.name).join(', ') || t.artist || '', album: (t.album && t.album.title) || '', album_id: t.album && t.album.id != null ? 'lib-' + t.album.id : null, duration_ms: t.duration_ms, image: null })),
        ...saved.flat().filter((h) => h.uri).map((h) => ({ uri: h.uri, title: h.title, artist: h.creator || '', album: h.album || '', album_id: h.album_url ? idOf(h.album_url) : null, duration_ms: h.duration_ms, image: h.image || null })),
      ];
      if (!q.length) { toast(late ? 'Your songs on TIDAL or Qobuz did not load. Try again in a moment.' : 'Nothing to shuffle yet: add songs, or sign in to TIDAL or Qobuz', 'error'); return false; }
      rw.keep();
      return await playSourceItems(q, true, 'end', { ...o, shuffle: true });
    } catch (e) {
      if ((!e || e.name !== 'AbortError') && !passedOver(o)) toast(e.message, 'error');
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
    if (zid !== BROWSER && !needZone(zid, { play: true })) return Promise.resolve(false);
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
  // A TIDAL, Qobuz, or (in phone mode) Internet Archive song/album/playlist ref as `{svc, id}`.
  const svcRefOf = (u) => {
    if (!u) return null;
    let m = /^(tidal|qobuz):track:([A-Za-z0-9]+)$/.exec(u);
    if (m) return { svc: m[1], id: `track:${m[2]}` };
    m = /^https:\/\/(?:listen\.|www\.)?tidal\.com\/(?:browse\/)?(track|album|playlist)\/([A-Za-z0-9-]+)/.exec(u);
    if (m) return { svc: 'tidal', id: `${m[1]}:${m[2]}` };
    m = /^https:\/\/(?:open|play)\.qobuz\.com\/(track|album|playlist)\/([A-Za-z0-9]+)/.exec(u);
    if (m) return { svc: 'qobuz', id: `${m[1]}:${m[2]}` };
    if (phoneMode()) {
      m = /^(archive|podcasts|subsonic|jellyfin|plex):track:([A-Za-z0-9._-]+)$/.exec(u);
      if (m) return { svc: m[1], id: `track:${m[2]}` };
      m = /^https:\/\/(?:www\.)?archive\.org\/details\/([A-Za-z0-9._-]+)/.exec(u);
      if (m) return { svc: 'archive', id: m[1] };
      m = /^https:\/\/(?:www\.)?archive\.org\/download\/([A-Za-z0-9._-]+)\/([^?#]+)/.exec(u);
      if (m) {
        try {
          const file = decodeURIComponent(m[2]);
          if (file && !file.startsWith('/') && !file.split('/').includes('..')) {
            return { svc: 'archive', id: `track:${b64u(`${m[1]}\0${file}`)}` };
          }
        } catch { /* bad percent encoding */ }
      }
    }
    return null;
  };
  const svcDlJobsSeen = new Set();
  const svcDlCancelling = new Set();
  // Cancelled here: the node ends a running one only after the song it is on, its row goes at once
  const svcDlGone = new Set();
  const svcDlLive = (jobs) => (jobs || []).filter((j) => (j.state === 'running' || j.state === 'queued') && !svcDlGone.has(j.id));
  let svcDlWatch = null;
  let svcDlGen = 0;
  let svcDlHadDone = false;
  const applySvcDlJobs = (jobs) => {
    for (const id of [...svcDlGone]) if (!(jobs || []).some((j) => j.id === id)) svcDlGone.delete(id); // (ended there too)
    for (const j of jobs) {
      if (!svcDlJobsSeen.has(j.id) || !['done', 'failed', 'cancelled'].includes(j.state)) continue;
      svcDlJobsSeen.delete(j.id); svcDlGone.delete(j.id);
      // (the songs saved before a Cancel or an error stay: My songs is drawn again with them)
      if (j.done > 0 && phoneMode() && state.view === 'downloads') svcDlHadDone = true;
      if (j.state === 'done') toast(`Downloaded “${j.title}”: ${countOf(j.done, 'songs')}${j.failed ? `, ${j.failed} could not be` : ''}`);
      else if (j.state === 'failed') toast(`“${j.title}” could not be downloaded${j.error ? `: ${j.error}` : ''}`, 'error');
    }
  };
  const svcDlPopupOpen = () => transients.some((t) => t.open()) || !!$('dialog[open]') || pressing > 0;
  let svcDlClosedObs = null; let svcDlWaitTimer = null;
  const stopSvcDlWait = () => { if (svcDlClosedObs) { svcDlClosedObs.disconnect(); svcDlClosedObs = null; } if (svcDlWaitTimer) { clearInterval(svcDlWaitTimer); svcDlWaitTimer = null; } };
  const redrawSvcDlDone = () => {
    svcDlHadDone = false;
    Promise.resolve(render()).then(() => { if (keyedLast && lostFocus()) focusPage(); });
  };
  const waitSvcDlClosed = () => {
    if (svcDlClosedObs) return;
    const check = () => {
      if (!phoneMode() || state.view !== 'downloads') { svcDlHadDone = false; stopSvcDlWait(); return; }
      if (svcDlWatch) { stopSvcDlWait(); return; }
      if (svcDlPopupOpen()) return;
      stopSvcDlWait();
      if (svcDlHadDone) redrawSvcDlDone();
    };
    svcDlClosedObs = new MutationObserver(check);
    svcDlClosedObs.observe(document.body, { childList: true, attributes: true, attributeFilter: ['hidden', 'open', 'aria-busy'], subtree: true });
    svcDlWaitTimer = setInterval(check, 250);
  };
  const settleSvcDlWatch = (jobs) => {
    if (jobs.some((j) => j.state === 'running' || j.state === 'queued')) return;
    if (svcDlWatch) { clearInterval(svcDlWatch); svcDlWatch = null; }
    if (!svcDlHadDone) return;
    if (!phoneMode() || state.view !== 'downloads') { svcDlHadDone = false; stopSvcDlWait(); return; }
    if (svcDlPopupOpen()) { waitSvcDlClosed(); return; }
    stopSvcDlWait();
    redrawSvcDlDone();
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
      svcDlJobsSeen.add(j.id); svcDlGen++; // (a list asked before this one doesn't end the watch)
      toast(`Downloading “${title || j.title}” (${countOf(j.total, 'songs')}) ${phoneMode() ? 'to this phone' : 'into your library'}`);
      if ($('#svcdl')) await refreshSvcDl();
      watchSvcDl();
    } catch (e) { toast(e.message, 'error'); }
  };
  const svcDlItems = (ref, title) => (ref && svcDlOk() ? [{ label: phoneMode() ? 'Download to this phone' : 'Download to your library', icon: 'download', run: () => svcDownload(ref, title) }] : []);
  // The downloads under way, on My songs (phone) and My music (node)
  const svcDlListHtml = (jobs) => {
    const live = svcDlLive(jobs);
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
    const live = svcDlLive(jobs);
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
      // (not after another key or click of theirs meanwhile)
      if (keyedLast && !focusOpts.acted) {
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
      let acted = false; const markActed = (e) => { if (!e.repeat) acted = true; };
      if (had) for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, markActed, { capture: true, passive: true, signal: navCtl.signal });
      svcDlCancelling.add(id);
      svcDlGen++;
      let ok = false;
      try {
        await api('DELETE', `/sources/downloads/${encodeURIComponent(id)}`);
        ok = true;
        svcDlGone.add(id);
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
        const focusOpts = had && !acted ? { hadId: id, prevIdx } : { acted };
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
  // My songs in phone mode: songs kept before their length could be read have it worked out after an
  // update, beside everything else. Their rows get it as it comes, without the page being drawn again
  let lengthsPoll = null;
  const lengthsSoon = (main, songs) => {
    clearTimeout(lengthsPoll);
    lengthsPoll = setTimeout(async () => {
      if (state.view !== 'downloads') return;
      const gen = navGen; let d = null; try { d = await api('GET', '/offline'); } catch { /* asked again */ }
      if (state.view !== 'downloads' || gen !== navGen) return;
      for (const t of (d && d.tracks) || []) {
        const s = songs.get(t.id); if (!s || !t.duration_ms || s.duration_ms) continue;
        s.duration_ms = t.duration_ms;
        $$(`.track[data-tid="${CSS.escape(String(t.id))}"] .dur`, main).forEach((c) => { c.textContent = fmt(t.duration_ms); });
      }
      if (!d || d.lengths_pending) lengthsSoon(main, songs);
    }, 2000);
  };
  // Reads /sources using module-scope api so navigation away never aborts an in-flight read or lets a stale pre-bump response overwrite state.sources.
  const readHomeSources = (view) => {
    const gen = state.svcRankGen || 0;
    return api('GET', '/sources').then((l) => {
      if (state.sources) return;
      if (gen === (state.svcRankGen || 0)) { state.sources = l; applySourcesOff(); }
      else if (state.view === view) return readHomeSources(view);
    }, () => {});
  };
