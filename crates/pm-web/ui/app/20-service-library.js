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
      return `<div class="svclib-part" data-svckind="${k}"><div class="section-head"><h4>${label}</h4></div>${body}</div>`;
    }).join('');
    return `<section class="section svclib" data-svclib="${svc}"><div class="section-head"><h3>Your ${esc(name)}</h3></div>${parts}</section>`;
  };
  const svcLibHtml = () => (offers('service-library') && !isOffline() ? `<div id="svclib">${SVC_LIB.map(([svc, name]) => svcLibSection(svc, name, svcLibKept(svc))).join('')}</div>` : '');
  // Play an album or collection of a service at once (in the zone's turn, as every Play: a later
  // press is never replaced by an earlier one's late answer)
  const playSvcItem = async (svc, id, anchor, o = {}) => {
    if (!onBrowser(o) && !o.turn) return withTurn(state.zone, o, (o2) => playSvcItem(svc, id, anchor, o2));
    let it;
    try { it = await api('GET', `/sources/${svc}/items/${encodeURIComponent(id)}`, undefined, { signal: o.turn && o.turn.signal }); } catch (e) { return toast(e.message, 'error'); }
    const q = it.tracks.filter((x) => x.url).map((x) => ({ uri: x.url, title: x.title, artist: x.artist || it.creator || '', album: it.title, duration_ms: x.duration_ms, image: it.image || null }));
    if (!q.length) return toast(`Nothing in “${it.title}” plays here`, 'error');
    return playSourceItems(q, true, 'end', { ...o, shuffle: false });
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
      $$('[data-tile]', part).forEach((b) => b.onclick = (e) => {
        if (e.target.closest('[data-tileplay]')) return;
        const t = tiles[Number(b.dataset.tile)];
        if (t) setView(k === 'artists' ? 'source-artist' : 'source-item', { source: svc, id: t.id });
      });
      $$('[data-tileplay]', part).forEach((b) => b.onclick = async (e) => {
        e.stopPropagation();
        const t = tiles[Number(b.dataset.tileplay)];
        if (!t || k === 'artists') { if (t) setView('source-artist', { source: svc, id: t.id }); return undefined; }
        return playSvcItem(svc, t.id, b);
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
        if (old && !old.hidden) { const gone = document.createElement('div'); gone.hidden = true; gone.dataset.svclib = svc; old.replaceWith(gone); }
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
        const fresh = document.createElement('div');
        fresh.innerHTML = svcLibSection(svc, name, lib);
        const el = fresh.firstElementChild;
        box.replaceWith(el);
        if (svcLibHas(lib)) bindSvcLib(el, svc, lib);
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
