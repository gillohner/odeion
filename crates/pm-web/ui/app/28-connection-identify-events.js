        default:
          main.innerHTML = emptyState('compass', 'Unknown view', '');
      }
      bindTiles();
      $$('[data-artist]', main).forEach((el) => el.onclick = () => setView('artist', Number(el.dataset.artist)));
      $$('[data-back]', main).forEach((b) => b.onclick = () => goBack(b.dataset.back));
      $$('[data-empty-action]', main).forEach((b) => b.onclick = () => (b.dataset.emptyAction === 'search' ? searchTab() : setView(b.dataset.emptyAction)));
      bindResign(main);

      // (links: Ctrl/⌘-click or a middle click opens the page in a new tab)
      $$('[data-crumb-kind]', main).forEach((b) => b.onclick = inAppClick(() => (b.dataset.asBack ? $('.pagebar > [data-back]', main).click() : setView('item', { kind: b.dataset.crumbKind, id: b.dataset.crumbId }))));
      bindTrackRows(main, lists);
      // A read that failed (failedHtml): Try again draws the page from the start, with its loader (and
      // puts the focus on the new Try again or the heading, retryPage)
      $$('[data-failed] [data-retry]', main).forEach((b) => { if (!b.onclick) b.onclick = (ev) => busy(b, () => retryPage(() => { if (state.drawnPage === v) state.drawnPage = null; return render(); }, null, b.closest('[data-failed]') || b), ev); });
    } catch (e) {
      state.redrawFailed = true;
      if ((listMine && listStale(v, listMine)) || (drawStale && drawStale())) { // (an older list's or playlist draw's error over a newer one)
        // (Settings or Sources, still open: it ends when the newer draw does, as when its read answers, so Try
        // again's loader or the top line stays until the page is drawn)
        const newer = lastDrawing; return (v === 'settings' || v === 'sources') && state.view === v && newer && newer !== ownDrawing ? newer.done : undefined;
      }
      const heldPl = v === 'playlist' ? plHolds.get(state.viewArg) : null; // (its Try again draws it in place, on this visit only: a fresh open is a new navGen)
      const pfRetry = v === 'playlist' && state.plPfRetry && state.plPfRetry.id === state.viewArg && state.plPfRetry.gen === navGen ? state.plPfRetry : null;
      const hadRetry = !!pfRetry && !pfRetry.acted;
      if (pfRetry) { pfRetry.ctl.abort(); state.plPfRetry = null; }
      if (state.drawnPage === v || (v === 'library' && state.drawnPage === 'library:node')) state.drawnPage = null; // (Albums, Artists, Node library: Try again draws it from the start)
      // The page keeps its name above the notice (Songs, Albums, Confirm matches… said only the
      // reason, not which page it was), with the library's chips where it has them; a collection
      // keeps its way back
      const head = NAV_VIEWS.includes(v) && VIEW_LABELS[v] ? pageHead(VIEW_LABELS[v], null) : v === 'playlist' ? backBtn('playlists', 'Collections') : '';
      main.innerHTML = head + failedHtml(e, 'navretry');
      $$('[data-back]', main).forEach((b) => b.onclick = () => goBack(b.dataset.back));
      const nr = $('#navretry', main); nr.onclick = () => { if (heldPl && plHolds.get(heldPl.id) === heldPl) heldPl.retry = navGen; retryPage(render, null, nr.closest('[data-failed]') || nr); };
      if (hadRetry && lostFocus()) $('#navretry', main).focus({ preventScroll: true });
    }
  };

  // ---- connection + events -------------------------------------------------
  // The connection to the node (docs/CONNECTION.md): one WebSocket on /v1/events that reconnects with
  // backoff and jitter, resyncs from the snapshot (seq, boot, library_rev) without a reload, pings for the
  // round-trip time, holds changes made while truly offline, and falls back to HTTP polling on flaky proxies.
  const WAKE_PING_MS = 1500;
  const WS_CONNECT_MS = 4000;
  const HTTP_FALLBACK_MS = 2500;
  const WS_RETRY_IN_FALLBACK_MS = 15000;
  const WAKE_GRACE_MS = 3000;
  const link = {
    ws: null, wsAt: 0, up: false, ever: false, attempt: 0, retry: null, retryAt: 0, tick: null, ping: null,
    pingId: 0, pingSent: 0, awaiting: false, missed: 0, rtt: null, pongs: false, loaded: false,
    seq: null, boot: null, libRev: null, downSince: 0, waiters: [],
    httpOk: false, wakeHttpOk: false, httpFallback: false, httpPoll: null, httpWsRetry: null, httpPollCount: 0,
    connectTimer: null, wakePingTimer: null, wakeUntil: 0, wakeWsRetried: false, wakePongP: null, wakeDone: null, wsFailures: 0, zonesFailures: 0, zonesOkStreak: 0,
  };
  const HOLD_MS = 8000;
  const nodeLabel = () => (state.info ? `${state.info.name} · ${countOf(state.info.library.tracks, 'songs')}` : 'Connected');
  // kind: 'ok' (connected) | 'wait' (reconnecting) | 'bad' (offline); true/false for ok/bad.
  const setConn = (kind, text) => {
    if (kind === true) kind = 'ok'; else if (kind === false) kind = 'bad';
    const c = $('#conn');
    const cls = 'node-status ' + kind;
    const st = kind === 'ok' ? 'connected' : kind === 'wait' ? 'reconnecting' : 'offline';
    const ms = kind === 'ok' && link.rtt != null ? ` · ${link.rtt} ms` : '';
    const title = kind === 'ok' ? (link.rtt != null ? `${text}. Round trip ${link.rtt} ms.` : text) : `${text}. Click to retry now.`;
    if (c.className !== cls) c.className = cls;
    if (c.dataset.state !== st) c.dataset.state = st;
    wordsIn($('.node-text', c), text + ms);
    if (c.title !== title) c.title = title;
    const bar = $('#connbar');
    if (bar) {
      const was = bar.hidden;
      const hide = kind === 'ok';
      const bcls = 'connbar ' + kind + (bar.classList.contains('low') ? ' low' : '');
      if (bar.hidden !== hide) bar.hidden = hide;
      if (bar.className !== bcls) bar.className = bcls;
      wordsIn($('.connbar-text', bar), text);
      // (on a phone it sits above the mini player: placed when visible or toggling, and a toast on
      // screen moves above it or back down. It keeps .low meanwhile: placeConnbar decides where it goes)
      if (!hide || was !== hide) placeConnbar();
      if (was !== hide && toastBox.classList.contains('show')) placeToast(toastBox);
    }
  };
  const whenConnected = (startedAt = Date.now()) => {
    const left = () => HOLD_MS - (Date.now() - startedAt);
    const expired = () => new Error('Not connected to the node, so nothing was changed. Try again when it is back.');
    if (left() <= 0) return Promise.reject(expired());
    const wakeWait = Date.now() < link.wakeUntil && (link.wakeP || link.wakePongP);
    if (wakeWait) {
      let wt;
      return Promise.race([
        Promise.race([link.wakeP, link.wakePongP].filter(Boolean)),
        new Promise((_, reject) => { wt = setTimeout(() => reject(expired()), left()); }),
      ]).then(() => {
        clearTimeout(wt);
        if (left() <= 0) throw expired();
        if (!link.ever || link.up || link.httpOk) return undefined;
        return whenConnected(startedAt);
      }, (e) => { clearTimeout(wt); throw e; });
    }
    if (!link.ever || link.up || link.httpOk) return Promise.resolve();
    linkHint();
    return new Promise((resolve, reject) => {
      const w = {
        resolve: () => { if (left() <= 0) reject(expired()); else resolve(); },
        timer: setTimeout(() => { link.waiters = link.waiters.filter((x) => x !== w); reject(expired()); }, left()),
      };
      link.waiters.push(w);
    });
  };
  const flushWaiters = () => { const ws = link.waiters; link.waiters = []; ws.forEach((w) => { clearTimeout(w.timer); w.resolve(); }); };
  // Someone is waiting on the node: retry now rather than at the end of a long backoff.
  const linkHint = () => { if (link.ever && !link.up && link.retry && link.retryAt - Date.now() > 1000) retryNow(); };
  const showDown = () => {
    if (phoneMode()) return; // the app's own backend on the phone: no node to lose
    clearInterval(link.tick);
    const paint = () => {
      if (link.up) { clearInterval(link.tick); return; }
      const secs = Math.max(0, Math.ceil((link.retryAt - Date.now()) / 1000));
      if (!navigator.onLine) setConn('bad', 'Offline: no network');
      else if (link.ever && Date.now() - link.downSince < 20000) setConn('wait', 'Reconnecting…');
      else setConn('bad', secs ? `Node offline · retrying in ${secs} s` : 'Node offline · retrying…');
    };
    paint(); link.tick = setInterval(paint, 1000);
  };
  const scheduleRetry = () => {
    clearTimeout(link.retry);
    // Short retries while it matters: someone waits on a held change, or the node has only just gone
    // (a restart is back within seconds); the long backoff after that spares a node that is really off
    const urgent = link.waiters.length > 0 || (link.downSince && Date.now() - link.downSince < 20000);
    const d = Math.min(urgent ? 1500 : 30000, 500 * 2 ** Math.min(link.attempt, 10));
    const wait = Math.round(d / 2 + Math.random() * d / 2);
    link.attempt = urgent ? Math.min(link.attempt + 1, 2) : link.attempt + 1; // after the fast phase: 2 → 4 → 8 → 16 → 30 s
    link.retryAt = Date.now() + wait;
    const conn = $('#conn'); if (conn) conn.dataset.retryAt = String(link.retryAt); // when the next retry is due (for tests)
    link.retry = setTimeout(() => { link.retry = null; clearRetryAt(); reconnect(); }, wait);
  };
  const goneDown = () => {
    if (signedOut()) return; // the Log in screen, not a dropped link
    if (phoneMode()) return; // (the phone's own backend has no events socket to drop)
    link.up = false; link.httpOk = false; link.wakeHttpOk = false; clearInterval(link.ping); link.awaiting = false;
    clearTimeout(link.connectTimer); link.connectTimer = null;
    clearTimeout(link.wakePingTimer); link.wakePingTimer = null;
    if (!link.downSince) link.downSince = Date.now();
    scheduleRetry(); showDown();
  };
  const clearWakePong = () => {
    clearTimeout(link.wakePingTimer); link.wakePingTimer = null;
    if (link.wakeDone) { link.wakeDone(); link.wakeDone = null; }
    link.wakePongP = null;
  };
  // Drop the socket without waiting for its close handshake (a dead peer may never answer).
  const dropSocket = () => {
    clearTimeout(link.connectTimer); link.connectTimer = null;
    clearWakePong();
    const ws = link.ws; link.ws = null;
    if (ws) { ws.onopen = ws.onclose = ws.onmessage = ws.onerror = null; try { ws.close(); } catch {} }
  };
  const reopenSocket = () => {
    dropSocket();
    link.up = false;
    if (!link.httpFallback && !link.wakeHttpOk) link.httpOk = false;
    clearInterval(link.ping); link.awaiting = false;
    openEvents();
  };
  const stopHttpFallback = () => {
    clearInterval(link.httpPoll); link.httpPoll = null;
    clearInterval(link.httpWsRetry); link.httpWsRetry = null;
    link.httpFallback = false; link.httpPollCount = 0; link.pollInFlight = false;
  };
  state.stopLink = () => { dropSocket(); stopHttpFallback(); };
  let zonesReadSeq = 0;
  let lastSocketSeq = 0;
  let lastAppliedZonesSeq = 0;
  state.bumpZonesSeq = () => { lastSocketSeq = ++zonesReadSeq; };
  const zonesTimeoutMs = () => Math.min(30000, 4000 + Math.min(link.zonesFailures, 6) * 4000);
  const apiTimed = (method, path, ms = 4000) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`Nothing came for ${Math.round(ms / 1000)} s`)), ms);
    return api(method, path, undefined, { signal: ac.signal }).finally(() => clearTimeout(timer));
  };
  const noteRemovedGroups = (oldZones, nextZones, activeId) => {
    if (activeId && !nextZones[activeId]) {
      const oldZ = oldZones[activeId];
      if ((oldZ && groupMemberIds(oldZ).length) || isGroupId(activeId)) {
        if (!state.removedGroups) state.removedGroups = new Set();
        state.removedGroups.add(activeId);
      }
    }
  };
  const applyZonesHttp = async (zones, reason, readSeq) => {
    if (link.up && reason !== 'wake') return;
    if (readSeq != null && (readSeq < lastSocketSeq || readSeq < lastAppliedZonesSeq)) return;
    if (readSeq != null) lastAppliedZonesSeq = readSeq;
    const oldZones = state.zones || {};
    const prevZoneId = state.zone;
    const prevActive = oldZones[prevZoneId];
    const prevIds = Object.keys(oldZones).sort().join(',');
    const nextZones = {};
    for (const z of (zones || [])) {
      const prev = oldZones[z.id];
      const pend = state.pendingTransport && state.pendingTransport.get(z.id);
      const nextZ = prev ? { ...z, volume: volShown(z.id, prev.volume, z.volume) } : z;
      if (pend) {
        pend.real = z.transport;
        if (z.transport === pend.wanted) state.pendingTransport.delete(z.id);
        else nextZ.transport = pend.wanted;
      }
      nextZones[z.id] = nextZ;
      if (state.removedGroups && !groupMemberIds(z).length) state.removedGroups.delete(z.id);
      countEvent(z.id);
      checkZoneStart(prev, nextZones[z.id]);
    }
    state.zones = nextZones;
    noteRemovedGroups(oldZones, nextZones, prevZoneId);
    markZonesSeen();
    const applied = syncZonesAfterChange({ prevZoneId, oldZones, reason });
    if (!applied) return;
    const nextIds = Object.keys(nextZones).sort().join(',');
    const zonesUiChanged = prevIds !== nextIds || (zones || []).some((nz) => {
      const oz = oldZones[nz.id];
      return !oz || oz.transport !== nextZones[nz.id].transport || oz.error !== nz.error || (oz.now_playing && oz.now_playing.item.id) !== (nz.now_playing && nz.now_playing.item.id);
    });
    if (state.view === 'zones' && zonesUiChanged) {
      if (zonesSliderBusy()) state.zonesNeedsRedraw = true;
      else render();
    }
  };
  const noteZonesOk = () => {
    if (link.zonesFailures > 0 && ++link.zonesOkStreak >= 2) {
      link.zonesFailures--;
      link.zonesOkStreak = 0;
    }
  };
  const noteZonesFail = () => {
    link.zonesOkStreak = 0;
    link.zonesFailures = Math.min(6, link.zonesFailures + 1);
  };
  const refreshStateHttp = async (reason) => {
    if (signedOut() || isOffline() || phoneMode()) return false;
    const seq = ++zonesReadSeq;
    const zMs = zonesTimeoutMs();
    const [infoRes, zonesRes] = await Promise.allSettled([apiTimed('GET', '/info'), apiTimed('GET', '/zones', zMs)]);
    if (signedOut() || (link.up && reason !== 'wake')) return false;
    const gotInfo = infoRes.status === 'fulfilled';
    const gotZones = zonesRes.status === 'fulfilled';
    if (!gotInfo && !gotZones) { link.httpOk = false; noteZonesFail(); return false; }
    if (gotInfo) {
      state.info = infoRes.value;
      watchScan(state.info);
      if (reason === 'wake') {
        if (offers('ai')) loadAiStatus().catch(() => {});
        else syncAiControls();
      }
    }
    if (!gotZones) {
      link.httpOk = false;
      noteZonesFail();
      if (!link.up && Date.now() >= link.wakeUntil) setConn('wait', `Nothing came for ${Math.round(zMs / 1000)} s`);
      return false;
    }
    noteZonesOk();
    link.httpOk = true; if (reason === 'wake') link.wakeHttpOk = true;
    link.ever = true; link.downSince = 0; clearInterval(link.tick);
    setConn('ok', nodeLabel());
    flushWaiters();
    await applyZonesHttp(zonesRes.value, reason, seq);
    return true;
  };
  const startHttpFallback = () => {
    if (phoneMode() || isOffline() || signedOut() || link.up || link.httpFallback) return;
    clearTimeout(link.retry); link.retry = null; clearRetryAt(); clearInterval(link.tick);
    link.httpFallback = true; link.ever = true; link.httpPollCount = 0; link.downSince = 0;
    if (link.httpOk) { setConn('ok', nodeLabel()); flushWaiters(); }
    link.httpPoll = setInterval(async () => {
      if (link.up || signedOut() || phoneMode() || document.visibilityState === 'hidden' || link.pollInFlight) return;
      link.pollInFlight = true;
      link.httpPollCount++;
      const seq = ++zonesReadSeq;
      const zMs = zonesTimeoutMs();
      try {
        const zones = await apiTimed('GET', '/zones', zMs);
        if (link.up || signedOut()) return;
        noteZonesOk();
        link.httpOk = true; link.downSince = 0; clearInterval(link.tick);
        setConn('ok', nodeLabel());
        await applyZonesHttp(zones, 'poll', seq);
        if (link.httpPollCount % 4 === 0) {
          apiTimed('GET', '/info').then((info) => { state.info = info; watchScan(info); if (!link.up && link.httpOk) setConn('ok', nodeLabel()); }).catch(() => {});
        }
        flushWaiters();
      } catch {
        link.httpOk = false;
        noteZonesFail();
        try {
          const info = await apiTimed('GET', '/info');
          if (!link.up) { state.info = info; watchScan(info); setConn('wait', `Nothing came for ${Math.round(zMs / 1000)} s`); }
        } catch {
          stopHttpFallback();
          if (!link.up) goneDown();
        }
      } finally {
        link.pollInFlight = false;
      }
    }, HTTP_FALLBACK_MS);
    link.httpWsRetry = setInterval(() => {
      if (link.up || signedOut() || phoneMode() || document.visibilityState === 'hidden') return;
      if (!link.ws || link.ws.readyState > 1) openEvents();
    }, WS_RETRY_IN_FALLBACK_MS);
  };
  const handleWsUnavailable = async () => {
    if (signedOut() || phoneMode() || isOffline()) { goneDown(); return; }
    const ok = await refreshStateHttp('fallback');
    if (link.up) return;
    if (ok) startHttpFallback();
    else { stopHttpFallback(); goneDown(); }
  };
  const clearRetryAt = () => { const c = $('#conn'); if (c) delete c.dataset.retryAt; };
  const retryNow = () => { clearTimeout(link.retry); link.retry = null; clearRetryAt(); link.attempt = 0; reconnect(); };
  let reconnectGen = 0; // only the latest attempt may report its result
  const reconnect = async () => {
    if (!link.loaded) return connect();
    // Phone mode (a network change, a tap on the status): no events socket to open, nothing to retry
    if (phoneMode()) return;
    const gen = ++reconnectGen;
    let info = null; try { info = await apiTimed('GET', '/info'); } catch { if (gen === reconnectGen && !link.up) goneDown(); return; }
    if (link.up) return; // a success from an older attempt still counts
    state.info = info;
    // When WebSockets have failed and never connected, bring HTTP state & held actions up immediately.
    if (link.boot == null && link.wsFailures >= 1) {
      refreshStateHttp('reconnect').then((ok) => {
        if (ok && !link.up) startHttpFallback();
      });
    }
    openEvents();
  };
  const sendPing = () => {
    const ws = link.ws; if (!ws || ws.readyState !== 1) return;
    if (link.awaiting && link.pongs && ++link.missed >= 2) { dropSocket(); goneDown(); return; }
    link.pingId++; link.pingSent = performance.now(); link.awaiting = true;
    try { ws.send(JSON.stringify({ type: 'ping', id: link.pingId })); }
    catch {
      // A suspended socket can fail synchronously on send before `onclose` runs.
      if (Date.now() < link.wakeUntil) reopenSocket();
      else { dropSocket(); goneDown(); }
    }
  };
  // Favourites', the queue's and an empty collection's empty states pick their button by whether
  // the library has songs (favWayOn: Open Songs or Add music, canShuffleMine: Shuffle my music); a
  // new song count from GET /info that turns "no songs" into "songs" or back draws the one on screen again
  const songsChanged = () => { const e = $('#main .empty[data-songs]'); if (e && ['favourites', 'queue', 'playlist', 'tags'].includes(state.view) && e.dataset.songs !== String(hasSongs())) render(); };
  // The library changed. What was kept from it goes at once (libraryForget); the page on screen is
  // drawn again (libraryRedraw)
  const libraryForget = () => {
    state.libGen = (state.libGen || 0) + 1;
    forgetAlbums(); forgetLibrarySearches(); state.tracksOld = new Set(state.trackCache.keys());
    // (a playlist change cut after 30 s: the node changed something, so the next read ends its hold, plHolds)
    plHolds.forEach((h) => { if (h.cut) { h.cut = false; h.after = Math.min(h.after, plDraws + 1); } });
  };
  const libraryRedraw = () => {
    // (the redraw below comes before the new song count, songsChanged)
    api('GET', '/info').then((i) => { state.info = i; watchScan(i); if (link.up) setConn('ok', nodeLabel()); songsChanged(); }).catch(() => {});
    if (['albums', 'tracks', 'artists', 'home', 'favourites', 'album', 'artist', 'playlists', 'playlist', 'genres', 'genre'].includes(state.view)) return render();
  };
  const libraryChangedNow = () => { libraryForget(); libraryRedraw(); };
  // The node says so after every write to the library (an import: once per file). A hidden tab
  // draws nothing: once, when it is looked at again. On the library's long lists the first change
  // is drawn at once and those that follow within a second with one redraw at its end; a
  // playlist's or an album's own page answers each one (a playlist's rows wait for the read after it)
  const LIBRARY_LISTS = ['albums', 'tracks', 'artists', 'home', 'favourites', 'genres', 'genre', 'playlists'];
  // (by the page's own clock, which never goes back: a wall clock set back would hold every redraw)
  let libActed = -1000; let libLater = null; let libMissed = false; let libLastNav = 0;
  const onLibraryChanged = () => {
    libraryForget();
    if (document.visibilityState === 'hidden') { libMissed = true; return; }
    if (!LIBRARY_LISTS.includes(state.view)) { libraryRedraw(); return; }
    const wait = libActed + 1000 - performance.now();
    if (wait <= 0) { libActed = performance.now(); libraryRedraw(); return; }
    // (another page opened after the last change that waits: that page was drawn after it, nothing
    // is owed; a change that came once that page was open is still drawn)
    libLastNav = navGen;
    if (!libLater) libLater = setTimeout(() => { libLater = null; if (libLastNav !== navGen) return; if (document.visibilityState === 'hidden') { libMissed = true; return; } libActed = performance.now(); libraryRedraw(); }, wait);
  };
  const flushMissedLib = (force = false) => {
    if (!libMissed || (!force && document.visibilityState === 'hidden')) return;
    libMissed = false; clearTimeout(libLater); libLater = null; libActed = performance.now();
    const genAt = navGen;
    state.redrawFailed = false;
    Promise.resolve(libraryRedraw()).finally(() => {
      if (state.redrawFailed && navGen === genAt) libMissed = true;
    });
  };
  let resolveZonesReady = null;
  let zonesReadyPromise = new Promise((r) => { resolveZonesReady = r; });
  state.whenZonesReady = (ms = 5000) => (state.zonesSeen ? Promise.resolve(true) : Promise.race([zonesReadyPromise.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]));
  const markZonesSeen = () => { state.zonesSeen = true; if (resolveZonesReady) { resolveZonesReady(); resolveZonesReady = null; } };
  const applySnapshot = (ev) => {
    clearTimeout(link.connectTimer); link.connectTimer = null;
    clearTimeout(link.wakePingTimer); link.wakePingTimer = null;
    link.wakeUntil = 0;
    if (link.wakeDone) { link.wakeDone(); link.wakeDone = null; }
    link.wakePongP = null;
    stopHttpFallback();
    lastSocketSeq = ++zonesReadSeq;
    link.httpOk = true; link.wakeHttpOk = false; link.wsFailures = 0; link.zonesFailures = 0; link.zonesOkStreak = 0;
    if (state.pendingTransport) state.pendingTransport.clear();
    const first = link.boot == null;
    const restarted = !first && ev.boot != null && ev.boot !== link.boot;
    const libChanged = !first && (restarted || (ev.library_rev != null && ev.library_rev !== link.libRev));
    const downFor = link.downSince ? Date.now() - link.downSince : 0;
    link.seq = ev.seq ?? null; link.boot = ev.boot ?? null; link.libRev = ev.library_rev ?? null;
    Object.keys(state.zones || {}).forEach(countEvent);
    const prevZones = state.zones || {};
    const prevZoneId = state.zone;
    const snapZones = {};
    for (const z of ev.zones) {
      const prev = prevZones[z.id];
      snapZones[z.id] = prev ? { ...z, volume: volShown(z.id, prev.volume, z.volume) } : z;
      if (state.removedGroups && !groupMemberIds(z).length) state.removedGroups.delete(z.id);
    }
    state.zones = snapZones;
    noteRemovedGroups(prevZones, snapZones, prevZoneId);
    ev.zones.forEach((z) => countEvent(z.id)); markZonesSeen();
    const wasUp = link.up;
    link.up = true; link.ever = true; link.attempt = 0; link.downSince = 0; clearInterval(link.tick);
    setConn('ok', nodeLabel()); checkHealth(); mountHelp(); if (isOwner()) findJob(); if (state.browserIndex < 0 && state.browserQueue.length) restoreBrowserQueue(); if (isOwner()) api('GET', '/node/settings').then((ns) => { const was = state.devOutputs; state.devOutputs = !!ns.dev_outputs; if (was !== state.devOutputs && state.view === 'zones') render(); }).catch(() => {});
    if (!wasUp) { clearInterval(link.ping); link.missed = 0; link.awaiting = false; sendPing(); link.ping = setInterval(sendPing, 10000); }
    flushWaiters();
    syncZonesAfterChange({ prevZoneId, oldZones: prevZones, reason: 'snapshot' });
    if (!first) {
      if (!wasUp) {
        // (My music: a list still waited for is asked once more, one that failed is read again)
        const mm = state.mineSt; if (mm && $('#mmfiles')) { if (mm.next) mm.next.again(); else if (!mm.loaded) { const a = document.activeElement; mm.moreFocus = keyedLast && !!a && a.matches('[data-mmretry]'); mm.load(); } }
      }
      if (libChanged) libraryChangedNow();
      if (downFor > 5000) toast(restarted ? 'Reconnected: the node restarted' : 'Reconnected');
    }
  };
  // Scan indicator: while the node says it is scanning, poll /info until it is done.
  let scanTimer = null;
  const showScanning = (on) => {
    const st = $('#status'); if (!st) return;
    const next = !!on;
    if (next === !!st.querySelector('.scanning')) return;
    st.innerHTML = next ? '<span class="scanning" title="Scanning library…"><span class="spin"></span><span class="scan-text">Scanning library…</span></span>' : '';
  };
  // ---- identify library (Settings card and the review view) ----
  let idTimer = null; let idRenderGen = 0; // an older card draw that answers last is dropped
  // A run's identified songs by method: " (9 by album, 3 by fingerprint)"
  const idHow = (by) => { const n = (k) => (by || {})[k] || 0; const parts = [[n('album_fit'), 'by album'], [n('fingerprint') + n('fingerprint+release'), 'by fingerprint'], [n('tag_match'), 'by title, artist and length']].filter(([x]) => x); return parts.length ? ` (${parts.map(([x, how]) => `${x} ${how}`).join(', ')})` : ''; };
  // "Bring back N skipped": asked (armed until `until`) and on its way (sending), kept outside the
  // card's markup so any redraw of the card keeps them (a poll's, a saved key's)
  const idUnskip = { armedUntil: 0, sending: false, lastKey: 0 };
  // The card's title: where the focus goes when a press removed its button (a key held down can't
  // press a title), and only when the focus was left on the page
  const focusCardTitle = () => { const blk = $('#idcard') && $('#idcard').closest('.set-block'); const h = blk && blk.querySelector('.set-name'); if (h && focusLeft()) { h.tabIndex = -1; h.focus(); } };
  // Confirm matches with nothing to confirm: "Open Identify" opens Node library with the Identify card
  // in view and its title focused (the card is far down the page; Settings has no Identify)
  const openIdentify = () => { state.libToIdentify = true; setView('library', 'node'); };
  // (the group with its IDENTIFY heading at the top, at once; .main's scroll-padding keeps it 8 px
  // clear of the top, or of the phone's sticky Library chips)
  const showIdentifyCard = () => { const grp = $('#idcard') && $('#idcard').closest('.set-group'); if (!grp || !focusLeft()) return; grp.scrollIntoView({ block: 'start', behavior: 'instant' }); focusCardTitle(); };
  // Node library's top line says the unsure songs too, as the card does (the card is far down the
  // page): one press to the review, no scroll. Drawn with the page from the same answer, so the line
  // doesn't grow after it shows, and a page redrawn by a scan's poll says nothing new
  const idUnsure = (st) => { if (!st || !st.counts) return 0; const running = st.phase ? st.phase === 'running' : !!(st.progress && st.progress.running); return running ? 0 : Number(st.counts.suggested || 0); };
  // Node library's top line comes in parts, each after a "·"; the line clips the dot of a part that
  // starts a row (.lsline), so a wrapped line never starts with "·" and a part moves down whole
  const lsPart = (html, attrs = '') => `<span class="lspart"${attrs}><span class="lsep" aria-hidden="true">· </span><span>${html}</span></span>`;
  const unsureSlot = (k) => k ? lsPart(`<button class="lnk" type="button" id="libreview">Review ${k.toLocaleString()} unsure</button>`, ` id="libunsure" data-n="${k}"`) : `<span id="libunsure" data-n="0"></span>`;
  // The AcoustID card's redraws carry over the key typed and what Check said (acidSays), and wait
  // while Check runs and for 2 s after a key press in the box (acidBusy): a new box under the caret
  // would end a phone keyboard's word
  let acidTypedAt = 0;
  let acidChecking = false; let acidHad = false; // (Check runs: disabled, on a page drawn again too; it had the focus when it was pressed)
  let acidKept = null; // { key, said } kept across failed reads until a card is drawn or Node library is left
  let idRunning = false; // (the card drawn last showed a run going: a read that fails is asked again, so its progress comes back)
  let idWritePromise = null; // (Write now in flight: kept across 1.5 s run redraws so focus, busy state, and single-send survive)
  let idRunPromise = null; // (Identify start + card refresh in flight: kept across scan/poll redraws so focus, busy state, and single-send survive)
  const acidBusy = () => acidChecking || (Date.now() - acidTypedAt < 2000 && !!document.activeElement && document.activeElement.id === 'acidkey');
  const acidSays = (o) => (o && o.textContent && !acidChecking ? { text: o.textContent, warn: o.classList.contains('warn-text') } : null);
  // `pre`: the answer the page asked for with its other parts ({ st } or { err }), used unless a
  // card was drawn since it was asked; `acid`: the key typed and Check's answer on the page before
  const renderIdentify = async (pre, acid = {}) => {
    clearTimeout(idTimer);
    const box = $('#idbox'); if (!box) return;
    if (pre && pre.gen !== idRenderGen) pre = null;
    const g = ++idRenderGen;
    const ak0 = $('#acidkey', box);
    const preAk = ak0 ? (ak0.value ? { val: ak0.value, focused: document.activeElement === ak0, s: ak0.selectionStart, e: ak0.selectionEnd, dir: ak0.selectionDirection } : null) : (acid.key || (acidKept && acidKept.key) || null);
    const preSaid = $('#acidcheck', box) ? acidSays($('#acidout', box)) : (acid.said || (acidKept && acidKept.said) || null);
    const setUnsure = (k) => {
      // Changed only when the count does, and a new count goes into the same button, so a redraw of
      // the card keeps the focus
      const lu = $('#libunsure'); const was = lu && lu.querySelector('#libreview');
      if (lu && lu.dataset.n !== String(k)) {
        if (was && k) { lu.dataset.n = String(k); was.textContent = `Review ${k.toLocaleString()} unsure`; } else { const had = was && document.activeElement === was; lu.outerHTML = unsureSlot(k); if (had) focusCardTitle(); }
      }
      const lb = $('#libreview'); if (lb) lb.onclick = () => setView('identify');
    };
    let st;
    try { if (pre && pre.err) throw pre.err; st = pre ? pre.st : await api('GET', '/library/identify'); } catch (e) {
      if (g !== idRenderGen || !box.isConnected || state.view !== 'library' || state.viewArg !== 'node') return;
      const akNow = $('#acidkey', box);
      const keep = akNow ? (akNow.value ? { val: akNow.value, focused: document.activeElement === akNow, s: akNow.selectionStart, e: akNow.selectionEnd, dir: akNow.selectionDirection } : null) : preAk;
      const saidNow = $('#acidcheck', box) ? acidSays($('#acidout', box)) : preSaid;
      if (!akNow || !keep) { box.textContent = e.message; setUnsure(0); }
      acidKept = keep ? { key: keep, said: saidNow } : null;
      if (keep || idRunning) {
        clearTimeout(idTimer);
        const retry = () => { if (acidBusy()) idTimer = setTimeout(retry, 1500); else renderIdentify(); };
        idTimer = setTimeout(retry, 3000);
      }
      return;
    }
    if (g !== idRenderGen || !box.isConnected) return;
    const c = st.counts; const p = st.progress;
    // One line says where identification stands (st.phase), before the numbers
    const n = (x) => Number(x || 0).toLocaleString(); const matches = (x) => `${n(x)} ${x === 1 ? 'match' : 'matches'}`;
    const ph = st.phase || (p.running ? 'running' : c.suggested ? 'needs_review' : c.unchecked ? 'new' : 'ready');
    const head = {
      running: `Working: ${n(p.done)} of ${n(p.total)}…`,
      needs_review: 'Finished',
      ready: c.unknown ? `Finished — nothing to review (${n(c.unknown)} not found)` : 'Finished — nothing to review',
      new: `${n(c.unchecked)} ${c.unchecked === 1 ? 'song' : 'songs'} not checked yet`,
      interrupted: `The last run was cut off when the node stopped${p.total ? ` (after ${n(p.done)} of ${n(p.total)})` : ''}. Identify carries on from there.`,
      failed: `It stopped after ${n(p.done)} of ${n(p.total)}: ${esc(p.stopped || 'an error')}. Identify carries on from there.`,
      empty: 'No songs yet: add music first.',
    }[ph] || '';
    // Review is optional (TASK-identify-less-review-1106): songs play and show as usual either way,
    // so the unsure ones are a secondary line, not a warning, and Identify stays the main button
    const reviewFirst = false;
    setUnsure(idUnsure(st));
    const unsure = ph === 'needs_review' && c.suggested ? `<p class="small muted idsub" id="idunsure">${n(c.suggested)} ${c.suggested === 1 ? 'song' : 'songs'} unsure (optional): songs play and show as usual, identified or not.</p>` : '';
    // Unsure songs whose files the node can't find now (a share offline, a folder moved): not counted above, as on Confirm matches
    const offline = c.suggested_missing ? `<p class="small muted" id="idmissing">${n(c.suggested_missing)} more unsure ${c.suggested_missing === 1 ? 'song’s file is' : 'songs’ files are'} out of reach now (a share offline or a folder moved); they wait until the files are back.</p>` : '';
    // A switch, Write now, or an AcoustID control with the keyboard on it keeps it through the redraw (its own change, or the 1.5 s one during a run)
    const keepSw = ['idauto', 'idwrite', 'acidkey', 'acidcheck', 'acidsave', 'acidclear', 'idwritenow', 'idrun'].find((id) => document.activeElement && document.activeElement.id === id && box.contains(document.activeElement));
    const ak1 = $('#acidkey', box);
    const keepAk = ak1 && ak1.value ? { val: ak1.value, focused: document.activeElement === ak1, s: ak1.selectionStart, e: ak1.selectionEnd, dir: ak1.selectionDirection } : ak1 ? null : preAk;
    const said = $('#acidcheck', box) ? acidSays($('#acidout', box)) : preSaid;
    acidKept = null; idRunning = ph === 'running';
    box.innerHTML = `<p class="idphase ${ph === 'failed' || ph === 'interrupted' ? 'warn-text' : ''}" id="idphase" data-phase="${esc(ph)}" role="status">${ph === 'running' ? '<span class="spin"></span> ' : ''}${head}</p>${unsure}${offline}
      ${(() => {
        // One bar, one segment per state (owner, 2026-11-04: half purple, half dark read as "half
        // done, half empty" while the rest was to confirm and not found): identified, to confirm,
        // not found, not checked; the counts under it with the segments' colours
        // (the songs to re-check are among the unsure ones: said with them, not counted twice)
        const parts = [['identified', c.identified, 'identified'], ['suggested', c.suggested, c.outdated ? `unsure (${n(c.outdated)} to re-check)` : 'unsure'], ['skipped', c.skipped, 'left as they are'], ['unknown', c.unknown, 'not found'], ['unchecked', c.unchecked, 'not checked yet']].map(([k, v, w]) => [k, Number(v || 0), w]);
        const said = parts.filter(([, v]) => v).map(([, v, w]) => `${n(v)} ${w}`).join(', ');
        const bar = `<div class="idbar" role="img" aria-label="${esc(c.total ? `${n(c.total)} ${c.total === 1 ? 'song' : 'songs'}: ${said}` : 'No songs yet')}">${parts.filter(([, v]) => v).map(([k, v]) => `<span class="idseg ${k}" style="flex-basis:${((v / Math.max(c.total, 1)) * 100).toFixed(3)}%"></span>`).join('')}</div>`;
        const legend = parts.filter(([, v]) => v).map(([k, v, w]) => `<span class="idkey"><span class="idswatch ${k}" aria-hidden="true"></span>${k === 'suggested' ? `<button class="lnk" type="button" data-view="identify" aria-label="Review ${n(v)} ${w}">${n(v)} ${w}</button>` : `${n(v)} ${w}`}</span>`).join(' ');
        return `${bar}<p class="small idlegend">${c.total ? `${n(c.total)} ${c.total === 1 ? 'song' : 'songs'}:` : ''}${legend ? ` <span class="idkeys">${legend}</span>` : ''}</p>`;
      })()}
      ${c.identified && c.by ? `<p class="small muted" id="idby">${[[c.by.tags, 'by their tags'], [c.by.album, 'by their folder as an album'], [c.by.fingerprint, 'by how they sound'], [c.by.title_artist, 'by their exact title, artist and length'], [c.by.auto, 'picked automatically <span class="pill" data-auto>auto</span>'], [c.by.you, 'by you']].filter(([n]) => n).map(([n, how]) => `${n} ${how}`).join(' · ')}</p>` : ''}
      ${!p.running && p.finished_at ? `<p class="small muted">Last run: ${fmtCount(p.identified)} identified${idHow(p.identified_by)}, ${fmtCount(p.suggested)} to confirm, ${fmtCount(p.unknown)} not found${p.errors ? `, ${fmtCount(p.errors)} errors` : ''}${(() => { const k = Object.values(p.settled || {}).reduce((a, b) => a + b, 0); return k ? `; ${fmtCount(k)} unsure ${k === 1 ? 'song' : 'songs'} picked automatically` : ''; })()}.</p>` : ''}
      ${(() => {
        // The AcoustID key lives here, with its state and a Check (owner, 2026-10-31): Settings
        // keeps no copy. Matching by how songs sound needs it; without it, title and artist only
        const ks = st.acoustid_state || (st.acoustid ? 'ok' : 'missing'); const where = '<a class="lnk" href="https://acoustid.org/new-application" target="_blank" rel="noopener">acoustid.org/new-application</a>';
        const pill = ks === 'ok' ? '<span class="pill ok">OK</span>' : ks === 'refused' ? '<span class="pill bad">Key refused</span>' : '<span class="pill">Key missing</span>';
        const words = ks === 'ok' ? `Matching by how songs sound uses ${st.acoustid_own ? 'your' : 'the node’s'} AcoustID key.`
          : ks === 'refused' ? `AcoustID refused the key (${esc(st.acoustid_detail || p.acoustid_refused || '')}), so songs are matched by title and artist only. Get a free one at ${where} and paste it here.`
          : `Songs are matched by their title and artist only. Matching by how they sound (AcoustID) finds more: get a free key at ${where} (register an application) and paste it here.`;
        return `<div class="set-row" id="acidrow"><div class="set-label"><div class="set-name">AcoustID key ${pill}</div><p class="set-help">${words}</p><form class="toolbar" id="acidform"><input class="input" name="key" id="acidkey" placeholder="${st.acoustid_own || ks === 'refused' ? 'A new key' : 'AcoustID application key'}" autocomplete="off" spellcheck="false" aria-label="AcoustID key"><button class="btn sm" type="button" id="acidcheck">Check</button><button class="btn sm primary" id="acidsave">Save key</button>${st.acoustid_own ? '<button class="btn ghost sm" type="button" id="acidclear">Remove</button>' : ''}<span class="small" id="acidout" role="status"></span></form></div></div>`;
      })()}
      ${(() => {
        // The two on/off settings are the Settings switch (a row with its name and help, like the
        // AcoustID key row above): saved as soon as they change, put back if the node refuses
        const sw = (id, name, help, on) => `<div class="set-row"><div class="set-label"><div class="set-name">${name}</div><p class="set-help">${help}</p></div><div class="set-ctl"><input type="checkbox" class="switch" role="switch" id="${id}" ${on ? 'checked' : ''} aria-label="${name}"></div></div>`;
        return sw('idauto', 'Match new songs automatically', 'After each scan that adds or changes songs, and once a week for songs not found. An unsure song whose best match is clearly ahead is settled too, marked auto.', st.auto_match !== false)
          + sw('idwrite', 'Write IDs into my files', 'MusicBrainz recording and release IDs; each file’s tags are backed up first. A song matched automatically counts at once for albums, Pubky tags and Pinakes, but its IDs go into the file only after you confirm it: Wrong match? on the song.', st.write_ids);
      })()}
      <div class="actions">${reviewFirst ? `<button class="btn primary" data-view="identify" id="idreview">Review ${matches(c.suggested)}</button>` : ''}<button class="btn ${reviewFirst ? '' : 'primary'}" id="idrun" ${p.running || ph === 'empty' ? 'disabled' : ''}>${c.unchecked ? 'Identify' : 'Identify again'}</button>${c.suggested && !reviewFirst ? `<button class="btn" data-view="identify">Review ${n(c.suggested)} unsure</button>${p.running ? '' : '<button class="btn ghost" id="idskipall" title="Leave every unsure song as it is: it plays and shows as usual, and Identify again leaves it alone">Skip all unsure</button>'}` : ''}${c.skipped ? `<button class="btn ghost" id="idunskip" ${idUnskip.sending ? 'disabled' : ''}>${idUnskip.armedUntil > Date.now() ? `Bring back all ${n(c.skipped)}? Press again` : `Bring back ${n(c.skipped)} skipped`}</button>` : ''}${st.write_ids ? '<button class="btn" id="idwritenow" title="Write the IDs found so far into the files">Write now</button>' : ''}</div>`;
    $$('[data-view="identify"]', box).forEach((b) => b.onclick = () => setView('identify'));
    const acf = $('#acidform'); if (acf) {
      const saveKey = async (key) => { try { await api('PUT', '/library/identify/settings', { acoustid_key: key }); const f = $('#acidkey'); if (key && f && f.value.trim() === key) f.value = ''; const o = $('#acidout'); if (o) o.textContent = ''; acidKept = null; toast(key ? 'AcoustID key saved: the next Identify also listens to the songs' : 'AcoustID key removed'); renderIdentify(); } catch (e) { toast(e.message, 'error'); } };
      needsText($('#acidkey'), $('#acidsave'));
      if (keepAk && keepAk.val) {
        const nak = $('#acidkey', box);
        if (nak) {
          nak.value = keepAk.val;
          nak.dispatchEvent(new Event('input', { bubbles: true }));
          if (keepAk.focused && (lostFocus() || document.activeElement === nak)) {
            if (document.activeElement !== nak) nak.focus({ preventScroll: true });
            try { nak.setSelectionRange(keepAk.s, keepAk.e, keepAk.dir || 'none'); } catch { /* no caret */ }
          }
        }
      }
      $('#acidkey').addEventListener('input', (e) => { if (e.isTrusted) { acidTypedAt = Date.now(); acidKept = null; } }); // (the box itself has the key from now on)
      acf.onsubmit = (e) => { e.preventDefault(); const k = $('#acidkey').value.trim(); return k ? saveKey(k) : undefined; };
      // Check: the key typed, else the one in use; nothing is saved
      // (a card drawn meanwhile, its read on its way when Check was pressed, waits and shows the answer)
      const chk = $('#acidcheck');
      const say = (text, warn, wait) => { const o = $('#acidout'); const b = $('#acidcheck'); if (!o || !b) { if (!wait && acidKept) acidKept.said = { text, warn }; return; } o.textContent = text; o.classList.toggle('warn-text', warn); b.disabled = wait; if (!wait && acidHad && lostFocus()) b.focus({ preventScroll: true }); };
      if (acidChecking) say('Checking…', false, true); else if (said) say(said.text, said.warn, false);
      chk.onclick = async () => { acidChecking = true; acidHad = document.activeElement === chk; const k = $('#acidkey').value.trim(); say('Checking…', false, true); let r; try { r = await api('POST', '/library/identify/key/check', k ? { acoustid_key: k } : {}); } catch (e) { r = { detail: e.message, ok: false }; } acidChecking = false; say(r.detail, !r.ok, false); acidHad = false; };
      const clr = $('#acidclear'); if (clr) clr.onclick = () => saveKey('');
    }
    // (Save key waits for a key again once it is saved, Remove goes with the key: Check has the focus then; other gone controls fall back to the card title)
    if (keepSw && lostFocus()) { const b = $(`#${keepSw}`, box); const to = b && !b.disabled ? b : /^acid/.test(keepSw) ? $('#acidcheck', box) : null; if (to) to.focus({ preventScroll: true }); else focusCardTitle(); }
    const au = $('#idauto'); if (au) au.onchange = async () => { try { await api('PUT', '/library/identify/settings', { auto_match: au.checked }); toast(au.checked ? 'New songs are matched after each scan, and clear unsure ones settled' : 'Songs are matched only when you press Identify, and every unsure one waits for you'); renderIdentify(); } catch (e) { toast(e.message, 'error'); au.checked = !au.checked; } };
    const wr = $('#idwrite'); if (wr) wr.onchange = async () => { try { await api('PUT', '/library/identify/settings', { write_ids: wr.checked }); toast(wr.checked ? 'IDs will be written into your files' : 'Your files stay as they are'); renderIdentify(); } catch (e) { toast(e.message, 'error'); wr.checked = !wr.checked; } };
    const wn = $('#idwritenow');
    if (wn) {
      wn.onclick = () => {
        if (idWritePromise) return undefined;
        const p = (async () => {
          try { const r = await api('POST', '/library/identify/write'); toast(`${fmtCount(r.written)} file${r.written === 1 ? '' : 's'} updated${r.skipped.length ? `, ${fmtCount(r.skipped.length)} left as they were (${r.skipped[0].reason})` : ''}`); }
          catch (e) { toast(e.message, 'error'); }
          finally { if (idWritePromise === p) idWritePromise = null; }
        })();
        idWritePromise = p;
        return p;
      };
      if (idWritePromise) busy(wn, () => idWritePromise, { type: 'redrawn' });
    }
    const run = $('#idrun');
    if (run) {
      run.onclick = () => {
        if (idRunPromise) return undefined;
        const p = (async () => {
          try { await api('POST', '/library/identify', { retry: !c.unchecked }); await renderIdentify(); }
          catch (e) { toast(e.message, 'error'); }
          finally { if (idRunPromise === p) idRunPromise = null; }
        })();
        idRunPromise = p;
        return p;
      };
      if (idRunPromise) busy(run, () => idRunPromise, { type: 'redrawn' });
    }
    // Skip all unsure: marked reviewed without an identity (kept out of re-checks); undoable
    // (the node's unskip of all brings back earlier skips too: the Undo says so when there are any)
    // (the Undo button goes with the click: the focus comes back to the card)
    const sk = $('#idskipall'); if (sk) sk.onclick = (ev) => busy(sk, async () => { let r; try { r = await api('POST', '/library/suggestions/skip', { all: true }); } catch (e) { throw noRoute(e); } const ub = toast(`${countOf(r.skipped, 'songs')} left as they are`, '', { label: undoLabel(r), run: async () => { const u = await unskipSongs({ all: true }); toast(`${countOf(u.restored, 'songs')} back for review`); if (state.view === 'identify') { setView('identify', undefined, 'replace'); focusReview(); return; } await renderIdentify(); focusCardTitle(); } }); renderIdentify().then(() => focusUndo(ub)); }, ev);
    // (a second press to confirm: it undoes every "Leave as is" at once, and the node answers how many
    // came back, not which, so there is no Undo for it)
    const us = $('#idunskip'); if (us) {
      // (a key's press: a click within 100 ms of its keydown; a key held down doesn't press it again)
      us.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { if (e.repeat) e.preventDefault(); else idUnskip.lastKey = Date.now(); } };
      us.onclick = (ev) => {
        if (idUnskip.sending) return undefined;
        // (the clicks of one double-click are one press, however slow; on a touch screen each tap of a
        // double-tap may come with detail 1, so a pointer press soon after the one that asked counts as
        // part of it; a key's press counts at once)
        if (ev && ev.detail > 1) return undefined;
        const byKey = Date.now() - idUnskip.lastKey < 100;
        if (idUnskip.armedUntil <= Date.now()) {
          // (30 s to press again: time enough for a switch or dwell; the card's redraws keep it)
          idUnskip.armedUntil = Date.now() + 30000; idUnskip.armedAt = Date.now();
          us.textContent = `Bring back all ${n(c.skipped)}? Press again`; toast(`Press again to bring back all ${n(c.skipped)} skipped songs for review`);
          setTimeout(() => { if (!idUnskip.sending && idUnskip.armedUntil <= Date.now()) { const b = $('#idunskip'); if (b) b.textContent = `Bring back ${n(c.skipped)} skipped`; } }, 30100);
          return undefined;
        }
        if (!byKey && Date.now() - idUnskip.armedAt < 500) return undefined;
        idUnskip.armedUntil = 0; idUnskip.sending = true; us.disabled = true;
        return busy(us, async () => {
          let u; try { u = await unskipSongs({ all: true }); } finally { idUnskip.sending = false; }
          toast(`${countOf(u.restored, 'songs')} back for review`); await renderIdentify(); focusCardTitle();
        }, ev).finally(() => { if (!idUnskip.sending) { const b = $('#idunskip'); if (b) { b.disabled = false; if (idUnskip.armedUntil <= Date.now()) b.textContent = `Bring back ${n(c.skipped)} skipped`; } } });
      };
    }
    clearTimeout(idTimer);
    // While a run goes on the card is drawn again (not while acidBusy)
    const idAgain = () => { if (acidBusy()) { idTimer = setTimeout(idAgain, 1500); return; } renderIdentify(); };
    if (p.running) idTimer = setTimeout(idAgain, 1500);
  };
  const watchScan = (info) => {
    const was = state.wasScanning; state.wasScanning = !!(info && info.scanning);
    showScanning(!!(info && info.scanning));
    clearTimeout(scanTimer);
    // A scan that ends says so, with what it could not read (fresh-eyes review)
    if (was && info && !info.scanning && info.library) {
      const ls = info.last_scan; const n = info.library.tracks;
      toast(`Library up to date: ${countOf(n.toLocaleString(), 'songs')}${ls && ls.error_count ? `. ${countOf(ls.error_count, 'files')} could not be read (Your library › Node library)` : ''}`, ls && ls.error_count ? 'error' : '');
      forgetAlbums();
      if (state.view === 'settings') renderAfterTyping(); else if (state.view === 'albums' || state.view === 'tracks') render();
    }
    if (info && info.scanning) scanTimer = setTimeout(async () => { try { const i = await api('GET', '/info'); state.info = i; setConn(true, `${i.name} · ${countOf(i.library.tracks, 'songs')}`); watchScan(i); songsChanged(); } catch { showScanning(false); } }, 2000);
  };
  const connect = async () => {
    try {
      // The page's first three reads go together: one after another, a slow link (remote access, a
      // phone's data) waited three round trips before the first page was asked for. (Logged in only:
      // without a token the first refusal alone opens Log in, with its reason. Each is read where it
      // was before; one that fails with /info is no unhandled rejection.)
      const early = state.token ? { me: api('GET', '/me').then((value) => ({ value }), (error) => ({ error })), zones: api('GET', '/zones') } : null;
      if (early) { early.zones.catch(() => {}); if (!state.zonesSeen && barKept().title) renderBar(); }
      state.info = await api('GET', '/info');
      document.body.classList.toggle('offline', isOffline());
      if (isOffline()) {
        // The app's local server: no zones, no events; the app switches back when the node is reachable
        setConn(true, `Offline · ${countOf(state.info.library.tracks, 'songs')} on this device`);
        if (early) state.me = (await early.me).value || { role: 'owner' };
        else { try { state.me = await api('GET', '/me'); } catch { state.me = { role: 'owner' }; } }
        state.sources = []; state.zones = {}; markZonesSeen(); state.zone = BROWSER;
        loadFavourites().catch(() => { state.favUris = new Set(); paintHearts(); });
        renderZoneName(); renderBar();
        link.loaded = true;
        if (!OFFLINE_VIEWS.has(state.view)) setView('downloads', undefined, 'replace'); else render();
        return;
      }
      document.body.classList.toggle('phone', phoneMode());
      if (phoneMode()) {
        // The app's own backend, no node: what it lists only (PHONE_CAPS); no zones, no events
        for (const c of PHONE_CAPS) document.body.classList.toggle(`no-${c}`, !offers(c));
        // The on-device list is the phone's own songs here
        $$('.nav-offline').forEach((b) => { const s = b.querySelector('span'); if (s) s.textContent = 'My songs'; b.title = 'My songs'; b.setAttribute('aria-label', 'My songs'); });
        setConn(true, state.info.name || 'This phone');
        search.placeholder = 'Search your music services'; search.setAttribute('aria-label', search.placeholder);
        try { state.me = await api('GET', '/me'); } catch { state.me = { role: 'owner' }; }
        state.zones = {}; markZonesSeen(); state.zone = BROWSER; state.pubkyUser = (state.me && state.me.pubky) || null; state.favUris = new Set();
        if (offers('sources')) loadSources().catch(() => {}); else state.sources = [];
        if (offers('bookmarks')) loadFavourites().catch(() => {});
        loadAiStatus().catch(() => {});
        dlLoad(); renderZoneName(); renderBar(); refreshQueue(false);
        link.loaded = true;
        const r = routeFromPath();
        if (r && r.v === 'search' && r.arg && r.arg.q) { search.value = r.arg.q; runSearch('replace', r.arg.in || 'everywhere'); } else if (r) setView(r.v, r.arg, 'replace'); else setView(phoneHome(), undefined, 'replace');
        return;
      }
      setConn(true, `${state.info.name} · ${countOf(state.info.library.tracks, 'songs')}`);
      watchScan(state.info);
      if (navigator.storage && navigator.storage.persist && !link.persistedAsked) {
        link.persistedAsked = true;
        navigator.storage.persist().catch(() => {});
      }
      // Apply zones as soon as /zones answers so the player bar and zone controls go live without waiting for /me.
      const zonesPromise = (early ? early.zones : api('GET', '/zones')).then((zones) => {
        if (!link.up && !state.zonesSeen) {
          const oldZones = state.zones || {};
          const prevZoneId = state.zone;
          state.zones = Object.fromEntries((zones || []).map((z) => [z.id, z])); markZonesSeen();
          link.httpOk = true; link.ever = true;
          syncZonesAfterChange({ prevZoneId, oldZones, reason: 'connect' });
        }
        return zones;
      }).catch(() => null);
      // Who this is. Only a backend without the route (404: one with no roles, where everyone is the
      // owner) is read as the owner. Any other failure is the node out of reach, as for /info above:
      // it says so and tries again, instead of showing the owner's controls to someone who may not be
      if (early) {
        const me = await early.me;
        if (me.error) { if (me.error.status !== 404) throw me.error; state.me = { role: 'owner' }; } else state.me = me.value;
      } else { try { state.me = await api('GET', '/me'); } catch (e) { if (e.status !== 404) throw e; state.me = { role: 'owner' }; } }
      document.body.classList.toggle('listener', isListener());
      recentRead(); // (another person's searches, left in this browser, go)
      drawMe().catch(() => {});
      loadAiStatus().catch(() => {});
      if (state.zonesSeen && !state.alongPending && state.presenceVisible == null && state.me) refreshAlong({ ifIdle: true });
      // Usage insights (usage.js): off unless the owner turned them on; asks the node once
      if (window.PM_USAGE) PM_USAGE.mount({ token: () => state.token, view: () => state.view, shell: shellMode, offline: isOffline, open: () => setView('settings', { tab: 'accounts', adv: true, jump: 'privacy' }), ask: (title, text, label, danger) => choiceDialog({ title, text, choices: [{ label, value: true, primary: true, danger: !!danger }] }).then((v) => v === true) });
      if (isOwner() || isListener()) loadSources().catch(() => {});
      if (isOwner()) {
        loadFavourites().catch(() => {});
        // The outputs, so the bar names a zone's device (a phone's USB DAC) without the picker first
        refreshOutputs();
      } else {
        state.favUris = new Set();
        // A listener's own bookmarks, from their homeserver (none until they connect it)
        loadFavourites().catch(() => {});
      }
      await zonesPromise;
      {
        const r = routeFromPath();
        if (r && r.v === 'search' && r.arg && r.arg.q) {
          search.value = r.arg.q;
          history.replaceState({ v: 'search', arg: r.arg, depth: 0 }, '', location.pathname + location.search);
          // A saved search's source applies to its first request, before the view is drawn.
          runSearch('pop', r.arg.in || 'everywhere');
        } else if (r) setView(r.v, r.arg, 'replace');
        else { const m = missedRoute(); setView(m ? m.v : state.view, undefined, 'replace'); if (m) toast(`No page at ${m.said}`); }
      }
      if (signinBack) { const b = signinBack; signinBack = null; state.signinFailed = b.why ? { svc: b.svc, why: b.why } : null; toast(b.text, b.kind); setView('settings', { tab: 'services', source: b.svc }); }
      link.loaded = true;
      openEvents();
    } catch (e) {
      if (signedOut()) return;
      link.httpOk = false;
      main.innerHTML = `<div class="notice warn">Cannot reach the node: ${esc(e.message)} It retries by itself.</div>`;
      { const said = document.getElementById('navstatus'); if (said && said.textContent === 'Loading…') said.textContent = ''; } // (the first loader's word)
      if (!link.downSince) link.downSince = Date.now();
      scheduleRetry(); showDown();
    }
  };
  // A zone's song going to none is held a moment before Now playing says "Nothing playing" in its
  // place (on a phone the open sheet, Up next, goes with it): a queue replace (Play from here, another
  // app playing an album) stops and clears the zone, fills it with new songs, and the first one opens
  // after, seconds for a streamed source. A Stop, or a queue played to its end, is drawn after 300 ms;
  // new songs in the queue, or a start asked here, wait for their song up to 10 s (as the node's load
  // does); an error is drawn at once. The queue fetch draws nothing meanwhile
  let npHold = null;
  // (the zone's last error event: a failed start may repeat the error text the zone already had, so
  // its state's error is no new one; the event says it is, before or after that state)
  let npErr = null;
  const freshErr = (zid) => !!npErr && npErr.zone === zid && Date.now() - npErr.at < 2000;
  const dropNpHold = () => { if (npHold) { clearTimeout(npHold.timer); npHold = null; } };
  const holdNpIdle = (zid, long) => {
    dropNpHold();
    const hold = { zone: zid, uri: overlay.dataset.npuri || '' };
    hold.timer = setTimeout(() => {
      if (npHold !== hold) return;
      npHold = null;
      const z = state.zones[zid];
      if (zid === state.zone && z && !z.now_playing && !overlay.hidden) renderNowPlaying();
    }, long ? 10000 : 300);
    npHold = hold;
  };
  // (held: this zone, still without a song, and Now playing still showing the song that went)
  const npHeld = () => !!npHold && npHold.zone === state.zone && !(currentZone() || {}).now_playing && overlay.dataset.npidle !== '1' && (overlay.dataset.npuri || '') === npHold.uri;
  // (the queue holds songs it did not before: a replace's items all come with new ids)
  const newSongs = (o, n) => !!(n.queue && n.queue.length) && !(o.queue || []).some((x) => x.id === n.queue[0].id);
  const openEvents = () => {
    clearTimeout(link.retry); link.retry = null; clearRetryAt();
    dropSocket();
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/v1/events${tokenQ()}`);
    link.ws = ws;
    link.wsAt = Date.now();
    const connectMs = Math.min(16000, WS_CONNECT_MS + Math.min(link.wsFailures, 6) * 2000);
    const armConnectTimer = (ms) => {
      clearTimeout(link.connectTimer);
      link.connectTimer = setTimeout(() => {
        if (link.ws !== ws || link.up) return;
        dropSocket();
        link.httpOk = false;
        link.wsFailures++;
        handleWsUnavailable();
      }, ms);
    };
    // Limit how long a WebSocket may sit in CONNECTING before falling back to HTTP.
    armConnectTimer(connectMs);
    ws.onopen = () => {
      if (link.ws !== ws || link.up) return;
      // Restart the limit once the socket opens so a slow large-queue snapshot gets its own growing window.
      const snapMs = Math.min(30000, 6000 + Math.min(link.wsFailures, 6) * 4000);
      armConnectTimer(snapMs);
    };
    ws.onclose = () => {
      if (link.ws === ws) {
        clearTimeout(link.connectTimer); link.connectTimer = null;
        clearWakePong();
        link.ws = null;
        link.wsFailures++;
        if (link.httpFallback) return;
        if (Date.now() < link.wakeUntil && !link.wakeWsRetried) {
          link.wakeWsRetried = true;
          reopenSocket();
          return;
        }
        // Only fall back on close immediately when WS has never succeeded (proxy blocking upgrades);
        // after an active WS session drops, keep the reconnecting banner during the 20 s fast-retry phase.
        const wsFallbackReady = link.boot == null
          ? link.wsFailures >= 2
          : (link.wsFailures >= 6 && link.downSince && Date.now() - link.downSince >= 20000);
        if (wsFallbackReady && link.loaded) {
          link.up = false; link.httpOk = false; clearInterval(link.ping); link.awaiting = false;
          handleWsUnavailable();
          return;
        }
        link.httpOk = false;
        goneDown();
      }
    };
    ws.onmessage = (m) => {
      let ev; try { ev = JSON.parse(m.data); } catch { return; }
      if (ev.type === 'pong') {
        clearWakePong();
        link.wsFailures = 0;
        link.wakeUntil = 0;
        if (ev.id === link.pingId) { link.rtt = Math.max(1, Math.round(performance.now() - link.pingSent)); link.awaiting = false; link.missed = 0; link.pongs = true; setConn('ok', nodeLabel()); }
        return;
      }
      // A snapshot (connected, reconnected, resynced): an outputs_changed may have been missed
      if (ev.type === 'snapshot') { applySnapshot(ev); renderBar(); followZonePop(); refreshOutputs(); return; }
      // Numbered events: a gap means something was missed, so ask for a fresh snapshot.
      if (typeof ev.seq === 'number' && link.seq != null) {
        if (ev.seq > link.seq + 1) ws.send(JSON.stringify({ type: 'resync' }));
        if (ev.seq > link.seq) link.seq = ev.seq;
      }
      // (the old queue's error while a Play's songs are still read is not that start's: readWait)
      if (ev.type === 'zone_event' && ev.event && ev.event.type === 'error' && state.starting && ev.zone === state.starting.zone && !state.starting.reads) startFail(ev.event.message, true);
      // (another zone's event the bar has already heard of changes nothing it shows; the dashboard may be on that zone)
      let barSame = false;
      if (ev.type === 'zone') {
        lastSocketSeq = ++zonesReadSeq;
        const old = state.zones[ev.state.id];
        const vol = old ? volShown(ev.state.id, old.volume, ev.state.volume) : ev.state.volume;
        let nextZone = vol === ev.state.volume ? ev.state : { ...ev.state, volume: vol };
        const pend = state.pendingTransport && state.pendingTransport.get(ev.state.id);
        if (pend) {
          pend.real = ev.state.transport;
          if (ev.state.transport === pend.wanted) state.pendingTransport.delete(ev.state.id);
          else if (nextZone === ev.state) nextZone = { ...ev.state, transport: pend.wanted };
          else nextZone.transport = pend.wanted;
        }
        state.zones[ev.state.id] = nextZone; countEvent(ev.state.id);
        if (!groupMemberIds(ev.state).length) {
          if (state.removedGroups) state.removedGroups.delete(ev.state.id);
          if (ev.state.id === state.zoneChoice.zone) state.zoneChoice.group = false;
          try { if (safeGetStorage('pm.zoneGroup') === ev.state.id) localStorage.removeItem('pm.zoneGroup'); } catch {}
        }
        barSame = !!old && ev.state.id !== state.zone && state.view !== 'dashboard';
        syncVolumeSliders(nextZone);
        checkZoneStart(old, ev.state);
        if (!old) { if (ev.state.id === state.zone && state.zonesSeen) ensureZone(); renderZoneName(); refreshAlong(); }
        if (ev.state.id === state.zone && (!old || old.queue_version !== ev.state.queue_version)) refreshQueue();
        // (the speaker renamed, which changes no queue_version; an empty Queue page: Shuffle my music comes
        // once the speaker says it is empty too. Not while the page still reads the queue: a playing speaker
        // sends four events a second, each would ask again and the page never be drawn)
        else if (ev.state.id === state.zone && state.view === 'queue' && state.queueKey != null && (!state.queue.length || old.name !== ev.state.name)) queueShown();
        // (also a song that stops or starts with the queue as it was: a plain Stop changes no
        // queue_version, so no queue fetch draws it, and Now playing would keep the stopped song.
        // No song is held first, for a queue replace's new song: see holdNpIdle)
        if (ev.state.id === state.zone && old && !overlay.hidden) {
          const was = old.now_playing ? old.now_playing.item.id : null; const now = ev.state.now_playing ? ev.state.now_playing.item.id : null;
          const replaced = newSongs(old, ev.state) || !!(state.starting && state.starting.zone === ev.state.id);
          if (now != null) { if (now !== was || npHold) { dropNpHold(); renderNowPlaying(); } }
          else if (was != null || npHeld()) {
            if (ev.state.error && (ev.state.error !== old.error || freshErr(ev.state.id))) { dropNpHold(); renderNowPlaying(); }
            else if (was != null || replaced) holdNpIdle(ev.state.id, replaced);
          }
        }
        if (state.view === 'zones' && (!old || old.transport !== nextZone.transport || old.error !== ev.state.error || (old.now_playing && old.now_playing.item.id) !== (ev.state.now_playing && ev.state.now_playing.item.id))) render();
      }
      // A zone that could not play (or seek) says why, once, for the zone this page plays to
      else if (ev.type === 'zone_event' && ev.event && ev.event.type === 'error' && ev.zone === state.zone) {
        const zn = state.zones[ev.zone]; toast(`${zn ? zn.name : 'This zone'}: ${ev.event.message || 'something went wrong'}`, 'error');
        // (a song held after it went, for a new one that may follow: that one failed, so "Nothing playing" now)
        npErr = { zone: ev.zone, at: Date.now() };
        if (npHold && npHold.zone === ev.zone) { dropNpHold(); if (!overlay.hidden && !(zn && zn.now_playing)) renderNowPlaying(); }
      }
      else if (ev.type === 'zone_removed') {
        // A group of yours went: rebuilt (follow it) or ended (back to your own zone). Ask first,
        // then fall back cleanly via syncZonesAfterChange.
        lastSocketSeq = ++zonesReadSeq;
        const oldZones = { ...(state.zones || {}) };
        const prevZoneId = state.zone;
        const old = oldZones[ev.zone];
        const wasGroup = !!(old && groupMemberIds(old).length) || isGroupId(ev.zone);
        if (wasGroup) {
          if (!state.removedGroups) state.removedGroups = new Set();
          state.removedGroups.add(ev.zone);
        }
        delete state.zones[ev.zone]; countEvent(ev.zone);
        syncZonesAfterChange({ prevZoneId, oldZones, reason: 'zone_removed' });
        return;
      }
      else if (ev.type === 'library_changed') { if (link.libRev != null) link.libRev++; onLibraryChanged(); }
      else if (ev.type === 'outputs_changed') refreshOutputs(); // a phone's USB DAC came or went
      else if (ev.type === 'jobs') { if (isOwner()) { jobs.eventAt = Date.now(); onJobs(ev.jobs || ev); } } // the owner's jobs, as the polling
      if (!barSame) renderBar();
      if (ev.type === 'zone' || ev.type === 'zone_removed') followZonePop();
    };
  };
  $('#conn').addEventListener('click', () => { if (!link.up) retryNow(); });
  $('#connretry').addEventListener('click', () => retryNow());
  window.addEventListener('online', () => { if (!link.up) retryNow(); });
  window.addEventListener('offline', () => { if (link.up) sendPing(); else showDown(); });
  // Phones and laptops suspend sockets in the background: ask the node over HTTP immediately on wake,
  // verify the socket via a short ping, drop & reopen if stuck, and avoid flashing a red banner on normal wakes.
  let lastWakeAt = 0;
  const wakeSync = (force = false) => {
    if ((!force && document.visibilityState === 'hidden') || signedOut()) return;
    flushMissedLib(force);
    if (!link.loaded) {
      if (link.retry) retryNow();
      return;
    }
    const now = Date.now();
    if (now - lastWakeAt < 100) return;
    lastWakeAt = now;
    if (isOffline()) { api('GET', '/info').then((i) => { state.info = i; setConn(true, `Offline · ${countOf(i.library.tracks, 'songs')} on this device`); }).catch(() => {}); return; }
    if (phoneMode()) { renderBar(); return; }
    link.wakeUntil = now + WAKE_GRACE_MS;
    link.wakeWsRetried = false;
    link.wakeHttpOk = false;
    clearWakePong();
    const wp = refreshStateHttp('wake').then((ok) => {
      if (!ok && !link.up && Date.now() >= link.wakeUntil) goneDown();
      if (link.wakeP === wp) link.wakeP = null;
      return ok;
    });
    link.wakeP = wp;
    if (link.ws && link.ws.readyState === 1) {
      link.awaiting = false;
      clearTimeout(link.wakePingTimer);
      link.wakePongP = new Promise((resolve) => { link.wakeDone = resolve; });
      const pingWs = link.ws;
      sendPing();
      if (link.ws !== pingWs) return;
      link.wakePingTimer = setTimeout(() => {
        clearWakePong();
        if (!link.awaiting || link.ws !== pingWs) return;
        reopenSocket();
      }, WAKE_PING_MS);
    } else if (!link.ws || link.ws.readyState !== 0 || (!link.httpFallback && (!link.wsAt || (now - link.wsAt) >= WAKE_PING_MS))) {
      clearTimeout(link.retry); link.retry = null; clearRetryAt(); link.attempt = 0;
      reopenSocket();
    }
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wakeSync(); });
  document.addEventListener('resume', () => { wakeSync(); });
  window.addEventListener('pageshow', () => { wakeSync(); });
  window.addEventListener('focus', () => { wakeSync(); });
  window.addEventListener('pmdesktop:resumed', () => { wakeSync(true); });
  connect();
})();
