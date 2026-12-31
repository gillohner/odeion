  // A small anchored menu (track ⋯, album actions). One at a time; Esc or the scrim closes it.
  const menuEl = document.createElement('div'); menuEl.className = 'popover menu'; menuEl.hidden = true; menuEl.setAttribute('role', 'menu'); document.body.appendChild(menuEl);
  // (the control that opened it says so while it is open)
  // (a More button says in its own markup that it opens a menu, and here whether it is open. Any
  // other button a menu is hung on, a Play that offers a choice only sometimes, the zone button's
  // sleep timer, says so only while that menu is open; the page or the search box never does)
  const menuSaid = (open) => {
    const a = menuAnchor; if (!a || !a.matches || !a.matches('button, [role="button"]')) return;
    if (open) { const was = a.getAttribute('aria-haspopup'); if (was !== 'menu') { a._menuPassing = true; a._menuWas = was; a.setAttribute('aria-haspopup', 'menu'); } a.setAttribute('aria-expanded', 'true'); }
    else if (a._menuPassing) { a._menuPassing = false; if (a._menuWas) { a.setAttribute('aria-haspopup', a._menuWas); a.setAttribute('aria-expanded', 'false'); } else { a.removeAttribute('aria-haspopup'); a.removeAttribute('aria-expanded'); } }
    else if (a.hasAttribute('aria-haspopup')) a.setAttribute('aria-expanded', 'false');
  };
  // Track pointer/touch/key holds so background refreshes & progressive coalescing never shift rows under a finger or open menu.
  let uiDown = false; let uiDownAt = 0;
  for (const [ev, on] of [['pointerdown', true], ['touchstart', true], ['keydown', true], ['pointerup', false], ['pointercancel', false], ['touchend', false], ['touchcancel', false], ['keyup', false]]) {
    document.addEventListener(ev, () => { uiDown = on; uiDownAt = Date.now(); }, { capture: true, passive: true });
  }
  const uiHoldState = () => ({ down: uiDown, at: uiDownAt });
  const listMoveHeld = (allowMenu = false) => !!(uiDown || (!allowMenu && $('.popover.menu:not([hidden])')) || $('dialog[open]') || $('#filter[data-composing]:focus', main) || (Date.now() - uiDownAt < 300));
  const waitListFree = async (aliveFn, optsOrMs = 150) => {
    const allowMenu = typeof optsOrMs === 'object' && optsOrMs !== null ? !!optsOrMs.allowMenu : false;
    const ms = typeof optsOrMs === 'number' ? optsOrMs : (optsOrMs && optsOrMs.ms) || 150;
    while (aliveFn() && listMoveHeld(allowMenu)) await new Promise((r) => setTimeout(r, ms));
  };
  const waitPollFree = async (aliveFn, busyFn, sig) => {
    while (aliveFn() && !(sig && sig.aborted)) {
      await waitListFree(() => aliveFn() && !(sig && sig.aborted));
      if (!aliveFn() || (sig && sig.aborted) || !busyFn()) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  const isValidSongAddr = (u) => typeof u === 'string' && (/^track:\d+$/.test(u) || /^(?:https?|pubky):\/\//.test(u));
  const itemWebUri = (it, kind = 'song') => {
    if (!it) return null;
    const seg = kind === 'track' ? 'song' : kind;
    const raw = [it.page, it.uri, ...(Array.isArray(it.entry_uris) ? it.entry_uris : [])];
    for (const v of raw) {
      if (v && /^(?:https?|pubky):\/\//.test(v)) return v;
    }
    if (seg === 'song' && typeof npPageId === 'function' && typeof uriOf === 'function') {
      for (const v of raw) {
        if (!v) continue;
        const pid = npPageId(v);
        const u = pid && uriOf('song', pid);
        if (u && /^(?:https?|pubky):\/\//.test(u)) return u;
      }
    }
    const u = it.id && typeof uriOf === 'function' && ['song', 'album', 'artist'].includes(seg) ? uriOf(seg, String(it.id)) : null;
    return u && /^(?:https?|pubky):\/\//.test(u) ? u : null;
  };
  const songUriCandidates = (x) => {
    if (!x) return [];
    const seen = new Set(); const out = [];
    const add = (addr) => {
      if (isValidSongAddr(addr) && !seen.has(addr)) {
        seen.add(addr); out.push(addr);
        const alt = state.savedCanonOf && state.savedCanonOf.get(addr);
        if (isValidSongAddr(alt) && !seen.has(alt)) { seen.add(alt); out.push(alt); }
      }
    };
    const push = (u) => {
      if (typeof u !== 'string' || !u) return;
      if (isValidSongAddr(u)) { add(u); return; }
      if (typeof npPageId === 'function' && typeof uriOf === 'function') {
        const pid = npPageId(u);
        if (pid) add(uriOf('song', pid));
      }
    };
    if (x.track_id != null) push(`track:${x.track_id}`);
    if (x.in_library && x.in_library.id != null) push(`track:${x.in_library.id}`);
    push(x.song_uri);
    if (Array.isArray(x.entry_uris)) for (const u of x.entry_uris) push(u);
    if (Array.isArray(x.sources)) for (const s of x.sources) { if (s && s.track_id != null) push(`track:${s.track_id}`); if (s && s.url) push(s.url); }
    push(x.page); push(x.uri);
    if (x.id && typeof uriOf === 'function') push(uriOf('song', x.id));
    return out;
  };
  const favRefsOf = (x) => songUriCandidates(x).map((u) => (/^track:(\d+)$/.test(u) ? { track_id: Number(u.slice(6)) } : { uri: u }));
  // Only delete multiple underlying entries when a row actually merged multiple entries/sources (or
  // multiple candidate refs are bookmarked); single library tracks preserve `{ track_id }` and
  // unmerged bookmark cards prefer their own URI/page over any attached `in_library` track.
  const removeFavRefsOf = (x) => {
    if (!x) return [];
    const all = favRefsOf(x);
    const faved = all.filter(isRefFaved);
    const tid = x.track_id != null ? Number(x.track_id) : (x.in_library && x.in_library.id != null ? Number(x.in_library.id) : null);
    const grp = tid != null ? trackFavRefs(null, tid) : null;
    const dedup = (arr) => {
      const out = [];
      const seen = new Set();
      for (const r of arr) {
        const k = favRefKey(r);
        if (k && !seen.has(k)) { seen.add(k); out.push(r); }
      }
      return out;
    };
    const merged = (Array.isArray(x.entry_uris) && x.entry_uris.length > 1) || (Array.isArray(x.sources) && x.sources.length > 1);
    if (grp && grp.length) {
      const base = faved.filter((r) => !(r.track_id != null && Number(r.track_id) === tid));
      return dedup([...grp, ...base]);
    }
    if (faved.length > 1 || (merged && faved.length)) return dedup(faved);
    if (tid != null && x.track_id != null) return [{ track_id: tid }];
    if (faved.length) return faved;
    const u = itemWebUri(x, x.kind || 'song');
    if (u) return [{ uri: u }];
    if (tid != null) return [{ track_id: tid }];
    return all.slice(0, 1);
  };
  const isRefFaved = (ref) => {
    if (!state.favUris || !ref) return false;
    if (ref.track_id != null) return state.favUris.has(`track:${ref.track_id}`);
    if (ref.album_id != null) {
      if (state.favUris.has(`album:${ref.album_id}`) || (state.favAlbumIds && state.favAlbumIds.has(Number(ref.album_id)))) return true;
      const al = Array.isArray(state.albums) ? state.albums.find((a) => a && Number(a.id) === Number(ref.album_id)) : null;
      return !!(al && al.release_mbid && state.favUris.has(`https://musicbrainz.org/release/${al.release_mbid}`));
    }
    if (ref.artist_id != null) {
      if (state.favUris.has(`artist:${ref.artist_id}`) || (state.favArtistIds && state.favArtistIds.has(Number(ref.artist_id)))) return true;
      const ar = Array.isArray(state.artists) ? state.artists.find((a) => a && Number(a.id) === Number(ref.artist_id)) : null;
      return !!(ar && ar.mbid && state.favUris.has(`https://musicbrainz.org/artist/${ar.mbid}`));
    }
    return !!(ref.uri && state.favUris.has(ref.uri));
  };
  const isItemFaved = (x) => favRefsOf(x).some(isRefFaved);
  const cleanTagTarget = (t) => { if (!t || typeof t !== 'object') return t; const { entries: _e, ...rest } = t; return rest; };
  const songTagTarget = (x) => {
    if (!x) return null;
    const refs = favRefsOf(x);
    if (!refs.length) return null;
    const primary = x.track_id != null ? { track_id: Number(x.track_id) } : (x.in_library && x.in_library.id != null ? { track_id: Number(x.in_library.id) } : refs[0]);
    const taggable = refs.filter((r) => r.track_id != null || /^(?:https?|pubky):\/\//.test(r.uri || ''));
    if (!taggable.length) return null;
    if (taggable.length > 1) return { ...primary, entries: taggable };
    return taggable[0];
  };
  const menuSourcesOf = (x, extraAlso = []) => {
    if (!x) return [];
    const out = []; const seen = new Set();
    const push = (s) => {
      if (!s) return;
      const key = s.url || (s.track_id != null ? `track:${s.track_id}` : s.service || '');
      if (!key || seen.has(key)) return;
      seen.add(key); out.push(s);
    };
    if (Array.isArray(x.sources)) for (const s of x.sources) push(s);
    const also = Array.isArray(x.also_on) ? x.also_on : extraAlso;
    for (const v of (also || [])) {
      if (!v || !v.url) continue;
      push({ service: v.source || serviceOfUrl(v.url), name: v.label || SERVICE_NAMES[v.source] || v.source, url: v.url, label: v.label || SERVICE_NAMES[v.source] || v.source, mode: 'full', available: true, chosen: false });
    }
    if (Array.isArray(x.entry_uris)) {
      for (const u of x.entry_uris) {
        if (!u) continue;
        const tid = /^track:(\d+)$/.test(u) ? Number(u.slice(6)) : null;
        const svc = tid != null ? 'library' : (serviceOfUrl(u) || 'web');
        const url = tid != null ? null : u;
        const key = url || `track:${tid}`;
        if (seen.has(key)) continue;
        push({ service: svc, name: SERVICE_NAMES[svc] || svc, url, track_id: tid, label: SERVICE_NAMES[svc] || svc, mode: tid != null ? 'library' : 'web', available: tid != null, chosen: false });
      }
    }
    return out;
  };
  const showSourcesSubmenu = (getAnchor, x, sourcesList) => {
    setTimeout(async () => {
      if (popPending) await popPending;
      const a = getAnchor();
      const targetAnchor = a && a.isConnected ? a : ($('#imore') || a);
      if (!targetAnchor) return;
      showMenu(targetAnchor, [
        { title: 'Sources' },
        ...sourcesList.map((v) => {
          const name = v.name || SERVICE_NAMES[v.service] || (v.label || '').split(' · ')[0] || 'Source';
          return {
            label: `${name}${v.chosen ? ' · plays by default' : ''}`,
            svc: srcSvc(v.service),
            icon: v.chosen ? 'check' : undefined,
            run: () => {
              if (v.available && (v.track_id != null || v.stream_uri)) {
                const row = {
                  ...(x || {}),
                  title: v.title || (x && x.title),
                  artist: v.artist || (x && x.artist),
                  album: v.album || (x && x.album),
                  image: v.image || (x && x.image),
                  duration_ms: v.duration_ms || (x && x.duration_ms),
                  track_id: v.track_id != null ? v.track_id : null,
                  uri: v.track_id != null ? null : v.stream_uri,
                  page: v.url || (x && x.page),
                };
                playSongs([row], 0, 'replace', { service: v.service, label: v.label || name }, targetAnchor);
              } else if (webUrl(v.url)) {
                openWeb(v.url);
              }
            },
          };
        }),
      ]);
    }, 0);
  };
  const colCheckOf = (x) => {
    if (!x) return null;
    if (x.track_id != null) return { has_track_id: x.track_id };
    if (x.in_library && x.in_library.id != null) return { has_track_id: x.in_library.id };
    const u = itemWebUri(x, x.kind || 'song');
    return u ? { has_uri: u } : null;
  };
  // Long-press on a phone, in a list that has Select: selection, with that row ticked (owner,
  // 2026-11-08); elsewhere (and right-click) the row's ⋯ menu
  const longPressSelect = (row) => {
    if (shellMode() !== 'phone' || !matchMedia('(pointer: coarse)').matches || !row.matches('.srow[data-srow], .track[data-i]')) return false;
    const sec = row.closest('.section'); const b = sec && $('.section-head [data-selstart]', sec); if (!b || b.classList.contains('selone')) return false;
    if (!sec.classList.contains('selecting')) b.click();
    // (the box is ticked directly: a click now would be taken for the long press's own release)
    const c = $('.selbox input', row); if (c && !c.checked) { c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); }
    return !!c;
  };
  // Android gesture haptics (`OdeionAndroid.haptic`, through `View.performHapticFeedback` so the
  // phone's own setting decides). Plain browsers have no `OdeionAndroid` and do nothing.
  const haptic = (kind) => {
    if (window.OdeionAndroid && typeof window.OdeionAndroid.haptic === 'function') {
      try { window.OdeionAndroid.haptic(kind); } catch {}
    }
  };
  let touchDown = false; let touchUpTimer = null;
  document.addEventListener('touchstart', () => { clearTimeout(touchUpTimer); touchDown = true; }, { capture: true, passive: true });
  for (const ev of ['touchend', 'touchcancel']) {
    document.addEventListener(ev, (e) => {
      if (e.touches && e.touches.length === 0) touchUpTimer = setTimeout(() => { touchDown = false; }, 100);
    }, { capture: true, passive: true });
  }
  const isTouchContext = (e) => e.pointerType === 'touch' || e.pointerType === 'pen' || (e.pointerType !== 'mouse' && touchDown);
  const canOpenMore = (b) => !!(b && !b.disabled && b.getAttribute('aria-busy') !== 'true' && b.getAttribute('aria-disabled') !== 'true' && !BUSY.has(b));
  const canSwipeMore = (more) => {
    const supersede = !!(more && menuPick && menuPick.anchor !== more && liveMenuAnchor(menuPick.anchor) === more && BUSY.get(more)?.ev?.type === 'redrawn');
    return { ok: !!(more && !more.disabled && (supersede || canOpenMore(more))), supersede };
  };
  // (a song or album name in a row is a link for the keyboard and Ctrl+click; right-click or a long press there is still the row's menu)
  const moreOf = (row) => row.querySelector('[data-smore], [data-cmore], [data-act="more"]');
  const NOT_ROW_PRESS = 'input, textarea, a[href]:not([data-act="song"], [data-act="album"], [data-ssong], [data-salbum])';
  document.addEventListener('contextmenu', (e) => { const row = e.target.closest && e.target.closest('.srow, .track, [data-srow]'); const more = row && moreOf(row); if (!more || e.target.closest(NOT_ROW_PRESS)) return; e.preventDefault(); if (longPressSelect(row)) return; if (isTouchContext(e) && canOpenMore(more)) haptic('long_press'); more.click(); });
  // Song rows on touch screens (docs/ux/responsive.md, build step 3): swipe right to play next, left to
  // add to a playlist (the owner's choice); a long press opens the row's menu, also where the browser
  // sends no contextmenu (iOS). Each runs the row's own ⋯ menu, so every kind of song row behaves alike.
  {
    let sw = null; let lastCtx = 0; let lastLong = 0; let longEnd = 0;
    document.addEventListener('contextmenu', (e) => { lastCtx = Date.now(); if (Date.now() - lastLong < 2000 && e.target.closest && e.target.closest('.srow, .track, [data-srow]')) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
    // the click a long press leaves on release (iOS) must not play the row
    document.addEventListener('click', (e) => {
      // the click iOS sends on releasing a long press: whatever is under the finger then (a row, the menu sheet)
      if (e.isTrusted && (Date.now() - longEnd < 400 || (Date.now() - lastLong < 1500 && e.target.closest && e.target.closest('.srow, .track, [data-srow]') && !e.target.closest('[data-smore], [data-cmore], [data-act="more"]')))) { e.preventDefault(); e.stopImmediatePropagation(); lastLong = 0; longEnd = 0; }
    }, true);
    const ROWS = '.srow, .track, [data-srow]';
    const reset = (row) => { row.style.transform = ''; row.classList.remove('swiping', 'swipe-ready'); delete row.dataset.swipeLabel; };
    document.addEventListener('touchstart', (e) => {
      if (sw) { clearTimeout(sw.timer); if (sw.on) reset(sw.row); }
      const row = e.target.closest && e.target.closest(ROWS);
      if (!row || e.touches.length !== 1 || e.target.closest('input, textarea, [data-qgrip], [draggable="true"], :is([data-card], [data-search]) a[href]') || row.closest('.selecting') || !moreOf(row)) { sw = null; return; }
      // (a link's or a search's row has no Play next: it isn't swiped)
      const t = e.touches[0];
      sw = { row, x: t.clientX, y: t.clientY, dx: 0, on: false, moved: false, readyDir: 0, noSwipe: row.hasAttribute('data-card') || row.hasAttribute('data-search') };
      sw.timer = setTimeout(() => { const s2 = sw; if (s2 && s2.row === row && !s2.moved && Date.now() - lastCtx > 800) { s2.long = true; lastLong = Date.now(); if (!longPressSelect(row)) { const more = moreOf(row); if (canOpenMore(more)) haptic('long_press'); if (more) more.click(); } } }, 600);
    }, { passive: true });
    document.addEventListener('touchmove', (e) => {
      if (!sw) return; const t = e.touches[0]; const dx = t.clientX - sw.x; const dy = t.clientY - sw.y;
      if (!sw.dir && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) { sw.moved = true; sw.dir = Math.abs(dx) > Math.abs(dy) * 1.5 ? 'x' : 'y'; } // locked on the first move
      if (sw.dir !== 'x' || sw.noSwipe) return;
      if (!sw.on) { sw.on = true; sw.row.classList.add('swiping'); }
      sw.dx = Math.max(-140, Math.min(140, dx));
      sw.row.style.transform = `translateX(${sw.dx}px)`;
      sw.row.dataset.swipeLabel = sw.dx > 0 ? 'Play next' : 'Add to collection';
      const ready = Math.abs(sw.dx) >= 80;
      const readyDir = ready ? (sw.dx > 0 ? 1 : -1) : 0;
      if (ready && readyDir !== sw.readyDir && canSwipeMore(moreOf(sw.row)).ok) haptic('threshold');
      sw.readyDir = readyDir;
      sw.row.classList.toggle('swipe-ready', ready);
    }, { passive: true });
    const end = () => {
      if (!sw) return; clearTimeout(sw.timer); const s2 = sw; sw = null;
      if (s2.long) longEnd = Date.now();
      if (!s2.on) return;
      reset(s2.row);
      if (Math.abs(s2.dx) >= 80) {
        const more = moreOf(s2.row);
        // A swipe on a redrawn row supersedes the earlier swipe's in-flight menu read, while a
        // tap-opened menu's busy button still ignores swipes.
        const { ok, supersede } = canSwipeMore(more);
        if (!ok) return;
        menuPick = { id: ++menuPickSeq, label: s2.dx > 0 ? 'Play next' : 'Add to collection', at: Date.now(), anchor: more };
        if (supersede) { const ev = new MouseEvent('click', { bubbles: true }); ev._supersede = true; more.dispatchEvent(ev); }
        else more.click();
      }
    };
    document.addEventListener('touchend', end, { passive: true });
    document.addEventListener('touchcancel', () => { if (sw) { clearTimeout(sw.timer); if (sw.on) reset(sw.row); sw = null; } }, { passive: true });
  }
  // The keyboard in a ⋯ menu: opened with Enter or Space, the menu takes the focus; ↑ ↓ Home End move
  // through its items (← → skip no song there), Esc and Tab close it, and the focus goes back to its
  // ⋯ (Tab then goes on from there), after an item too, so a page drawn again keeps it on the row.
  // Before, the focus stayed on the ⋯ and no item could be reached without a mouse; after one it
  // fell to the page. A mouse or a finger leaves the focus as it was.
  let menuAnchor = null;
  let liveMenuAnchor = (b) => b;
  const syncMenuAnchor = () => {
    if (menuEl.hidden || !menuAnchor || menuAnchor.isConnected) return;
    const next = liveMenuAnchor(menuAnchor);
    if (!next || next === menuAnchor || !next.isConnected) return;
    menuSaid(false);
    menuAnchor = next;
    menuSaid(true);
  };
  if (typeof main !== 'undefined' && main) new MutationObserver(syncMenuAnchor).observe(main, { childList: true, subtree: true });
  // (only after a key: a clicked item keeps the focus where the mouse left it)
  const menuBack = () => { syncMenuAnchor(); const a = menuAnchor; if (keyedLast && a && a.isConnected && menuEl.contains(document.activeElement)) a.focus({ preventScroll: true }); };
  menuEl.addEventListener('keydown', (e) => {
    // (a held Enter or Space that opened the menu presses none of its items: the menu focuses its first)
    if (e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target.closest('.pop-item')) { e.preventDefault(); return; }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.stopPropagation(); return; }
    if (e.key === 'Tab') { closeMenu(); return; }
    const items = $$('.pop-item:not([disabled])', menuEl); const i = items.indexOf(document.activeElement); const n = items.length;
    const to = !n ? null : e.key === 'ArrowDown' ? (i + 1) % n : e.key === 'ArrowUp' ? (i <= 0 ? n - 1 : i - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : null;
    if (to == null || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault(); e.stopPropagation(); items[to].focus({ preventScroll: true });
  });
  // (the menu's history entry is on top with nothing open: Back goes past it, menuLeft)
  const menuEntryLeft = () => !popPending && !!(history.state && history.state.transient) && !transients.some((t) => t.open());
  // (while a choice made before is at work its entry stays, for a dialog it opens later)
  const closeMenu = (fromBack) => { if (menuEl.hidden) return; menuBack(); menuEl.hidden = true; menuSaid(false); if (fromBack === true) return; if (menuBusyGen === navGen && menuBusyCount > 0) menuLeft = menuEntryLeft(); else popTransient(); };
  transients.push({ open: () => !menuEl.hidden, close: closeMenu }, { open: () => !zonePop.hidden, close: closePop }, { open: () => !qPanel.hidden, close: closeQPanel }, { open: () => !jobPop().hidden, close: closeJobPop });
  // Phones: a sheet closes with a swipe down while its list is at the top (it follows the finger;
  // a short pull springs back). A swipe that starts sideways or scrolls the list is left alone.
  const sheetSwipe = (el, close) => {
    let t = null;
    const end = (cancel) => {
      if (!t) return; const was = t; t = null;
      el.classList.remove('sheet-drag'); el.style.transform = '';
      if (!cancel && was.on && was.dy > Math.min(120, el.offsetHeight / 3)) close();
    };
    el.addEventListener('touchstart', (e) => {
      // (only with the sheet and every list in it between the finger and the sheet at their top)
      let inner = false; for (let a = e.target; a && a !== el; a = a.parentElement) if (a.scrollTop > 0) inner = true;
      t = shellMode() === 'phone' && e.touches.length === 1 && el.scrollTop <= 0 && !inner ? { x: e.touches[0].clientX, y: e.touches[0].clientY, dy: 0, on: false } : null;
    }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      if (!t) return;
      const dy = e.touches[0].clientY - t.y; const dx = e.touches[0].clientX - t.x;
      if (!t.on) {
        if (Math.abs(dy) < 10 && Math.abs(dx) < 10) return;
        if (dy < 0 || Math.abs(dx) > Math.abs(dy) || el.scrollTop > 0) { t = null; return; }
        t.on = true; el.classList.add('sheet-drag');
      }
      // The pull is the sheet's from its first move: the browser doesn't also pan (it would cancel the touch)
      if (e.cancelable) e.preventDefault();
      t.dy = Math.max(0, dy); el.style.transform = `translateY(${t.dy}px)`;
    }, { passive: false });
    el.addEventListener('touchend', () => end(false), { passive: true });
    el.addEventListener('touchcancel', () => end(true), { passive: true });
  };
  [[menuEl, closeMenu], [zonePop, closePop], [qPanel, closeQPanel], [jobPop(), closeJobPop], [volPop(), closeVolPop]].forEach(([el, close]) => { if (el) sheetSwipe(el, close); });
  const OWNER_MENU = /^tag|post about|link another|wrong match|homeserver|upload|copy to|rename|description|identify|which song|fix tags|delete|remove from library/i;
  let menuPick = null; // { id, label, at, anchor }: run that item of the next menu instead of showing it (row swipes)
  let menuPickSeq = 0;
  const takeMenuPick = (anchor) => ({ pickId: menuPick && menuPick.anchor === anchor ? menuPick.id : null, seqAtPress: menuPickSeq });
  // (the menu of the ⋯ pressed won't come: its swipe ends too. By that very swipe press, not the same song's on a page
  // opened since or a newer swipe on the redrawn row: a second swipe there keeps its action)
  const clearMenuPick = (pressed, pick = null) => {
    if (!menuPick) return;
    if (pick && pick.pickId != null) { if (menuPick.id === pick.pickId) menuPick = null; return; }
    if (menuPick.anchor === pressed) menuPick = null;
  };
  // `opts.all`: every item stays for a listener too (the items are names, not owner actions)
  let menuBusyGen = -1; let menuBusyCount = 0; // (choices at work on this page: only the last one done pops the menu's entry)
  let anyMenuSeq = 0;
  const showMenu = (anchor, items, opts = {}) => {
    if (signedOut() || accountForgotten) { menuPick = null; return; }
    const pickAnchor = menuPick ? liveMenuAnchor(menuPick.anchor) : null;
    if (opts.pickId != null) {
      if (menuPick && menuPick.id === opts.pickId && pickAnchor === anchor && Date.now() - menuPick.at > 4000) {
        menuPick = null;
      } else if (!menuPick || menuPick.id !== opts.pickId || pickAnchor !== anchor) {
        if (menuPick && menuPick.id === opts.pickId) menuPick = null;
        return;
      }
    } else if (menuPick) {
      if (opts.seqAtPress != null) {
        if (menuPick.id > opts.seqAtPress && pickAnchor === anchor) return;
        menuPick = null;
      } else if (pickAnchor !== anchor || Date.now() - menuPick.at > 4000) {
        menuPick = null;
      }
    }
    if (isListener() && !opts.all) { items = items.filter((it) => it.title || it.own || !OWNER_MENU.test(it.label || '')); if (!items.some((it) => !it.title)) { if (menuPick && pickAnchor === anchor) { toast(`${menuPick.label} isn't available here`); menuPick = null; } return; } }
    ++anyMenuSeq;
    if (menuPick && (pickAnchor !== anchor || Date.now() - menuPick.at > 4000)) { menuPick = null; } // stale or another anchor: open as usual
    else if (menuPick) {
      const want = menuPick; menuPick = null; closeMenu();
      {
        const it = items.find((x) => !x.title && !x.disabled && String(x.label || '').replace(/…$/, '') === want.label);
        if (it) busy(anchor, () => it.run()); else toast(`${want.label} isn't available for this row`);
        return;
      }
    }
    // (a key used last, with the focus on the ⋯, the row it is in (the context menu key), nowhere, or
    // in the menu before (a sub-menu): not a mouse's click that left a menu item focused)
    const fa = document.activeElement;
    const keyed = keyedLast && (!fa || fa === document.body || fa === anchor || menuEl.contains(fa) || (fa.contains && fa.contains(anchor)));
    if (menuAnchor !== anchor) menuSaid(false); // (a menu opened from another one's place: that one is closed)
    menuAnchor = anchor;
    // (its name: its first heading, else what its opener is called)
    { const t = items.find((it) => it.title); menuEl.setAttribute('aria-label', (t && t.title) || anchor.getAttribute('aria-label') || anchor.title || 'Menu'); }
    // (each titled part is a group named by its title, so a screen reader says which part an item is in:
    // "Move to" before the zones; a title with nothing after it, "and 3 more on Pubky", describes the menu)
    const item = (it, i) => `<button class="pop-item ${it.on ? 'on' : ''}" data-mi="${i}" ${it.disabled ? 'disabled' : ''} ${it.on != null ? `aria-checked="${!!it.on}" role="menuitemradio"` : 'role="menuitem"'}>${it.face ? face(it.face) : it.svc ? svcBadge(it.svc) : it.icon ? icon(it.icon) : ''}<span>${esc(it.label)}${it.note ? `<span class="pop-note">${esc(it.note)}</span>` : ''}</span>${it.on ? icon('check', 'ic pop-check') : ''}</button>`;
    let html = ''; let open = false; let note = null;
    items.forEach((it, i) => {
      if (!it.title) { html += item(it, i); return; }
      if (open) html += '</div>';
      open = items.slice(i + 1).some((x) => !x.title) && !(items[i + 1] && items[i + 1].title);
      const id = `mtitle${i}`;
      if (open) html += `<div role="group" aria-labelledby="${id}"><div class="pop-title" id="${id}" aria-hidden="true">${esc(it.title)}</div>`;
      else { html += `<div class="pop-title" id="${id}" aria-hidden="true">${esc(it.title)}</div>`; if (i > 0 && !items.slice(i + 1).some((x) => !x.title)) note = id; }
    });
    if (open) html += '</div>';
    menuEl.innerHTML = html;
    if (note) menuEl.setAttribute('aria-describedby', note); else menuEl.removeAttribute('aria-describedby');
    // The item runs first: a page or dialog it opens, also later, takes the menu's entry; otherwise that is
    // popped once the item is done. (Popped at once, a later one would push an entry of its own with no tap
    // since, which Android's WebView skips: its Back would leave the page.) Back meanwhile goes past it (menuLeft)
    $$('[data-mi]', menuEl).forEach((b) => b.onclick = () => { syncMenuAnchor(); const target = menuAnchor && menuAnchor.isConnected ? menuAnchor : anchor; menuBack(); menuEl.hidden = true; menuSaid(false); const gen = navGen; if (menuBusyGen !== gen) { menuBusyGen = gen; menuBusyCount = 0; } menuBusyCount += 1; const p = busy(target, () => items[Number(b.dataset.mi)].run()); menuLeft = menuEntryLeft(); Promise.resolve(p).catch(() => {}).finally(() => { if (gen !== navGen || gen !== menuBusyGen) return; menuBusyCount = Math.max(0, menuBusyCount - 1); if (menuBusyCount === 0) popTransient(); }); });
    menuEl.hidden = false; menuSaid(true); pushTransient();
    const r = anchor.getBoundingClientRect(); const mw = 280;
    // Phones: a sheet from the bottom, not a dropdown that runs off the screen (UX review #3)
    menuEl.classList.toggle('sheet', shellMode() === 'phone');
    if (menuEl.classList.contains('sheet')) { menuEl.style.left = '0px'; menuEl.style.right = '0px'; menuEl.style.top = 'auto'; menuEl.style.bottom = '0px'; menuEl.style.width = 'auto'; } else {
      menuEl.style.left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw)) + 'px';
      menuEl.style.bottom = 'auto'; menuEl.style.right = 'auto'; menuEl.style.width = mw + 'px';
      // Below its ⋯; with no room there, above it, so the menu doesn't cover the ⋯ and the row it is
      // for; always inside the window, and with room on neither side as low as it fits (measured at
      // its own width, not as a sheet)
      const h = menuEl.offsetHeight; const below = r.bottom + 6; const above = r.top - 6 - h;
      const top = below + h <= window.innerHeight - 8 ? below : above >= 8 ? above : window.innerHeight - h - 8;
      menuEl.style.top = Math.max(8, Math.min(window.innerHeight - h - 8, top)) + 'px';
    }
    if (keyed) { const first = $('.pop-item:not([disabled])', menuEl); if (first) first.focus({ preventScroll: true }); }
    // A click outside only closes the menu (it does not also press what is under it).
    setTimeout(() => { const outside = (e) => { if (menuEl.hidden) { document.removeEventListener('click', outside, true); return; } if (!menuEl.contains(e.target)) { e.stopPropagation(); e.preventDefault(); document.removeEventListener('click', outside, true); closeMenu(); } }; document.addEventListener('click', outside, true); }, 0);
  };
  // Play on… on the page of a song, album, artist or collection: the zone in use is marked, the one picked is
  // used from now on and `play` starts there (its promise keeps the button busy). For everyone: a zone can have any name
  const playOnMenu = (btn, play, gen = navGen) => showMenu(btn, [{ title: 'Play on' }, ...zoneList().map((z) => ({ label: z.name, icon: 'zone', on: z.id === state.zone, run: () => { if (z.id !== BROWSER && !needZone(z.id, { gen, opener: btn && btn.id ? `#${CSS.escape(btn.id)}` : undefined })) return; selectZone(z.id, true); renderZoneName(); renderBar(); return play(); } }))], { all: true });
  // Whether collections are kept on a homeserver too: the same test as the Collections tiles' "not synced yet"
  // (pubkyUser() leaves state.pubkyUser unset on a node without Pubky, so only a known user counts)
  const toHomeserver = () => isListener() || !!state.pubkyUser;
  // Songs not identified yet go in too, kept on this node until they are: the toast says how many
  // of the n songs, after an add to a playlist picked or a new one. A song from a page (itemMenu)
  // comes as { id, local }: its page id says whether it is matched.
  // (only where collections go to a homeserver at all: a listener's always do, the owner's once the node is
  // signed in to Pubky, phone mode's once this phone is. Without one, every song stays here anyway, so the
  // note would only promise a homeserver that isn't there)
  const stayNote = (tracks) => {
    if (!toHomeserver()) return '';
    const n = tracks.length; const localN = tracks.filter((t) => t && ('local' in t ? t.local : !trackHasId(t))).length;
    return localN ? `. ${localN === n ? (n === 1 ? 'It stays' : 'They stay') : `${localN} ${localN === 1 ? 'stays' : 'stay'}`} on this node until you pick which song ${localN === 1 ? 'it is' : 'each is'} (⋯ › Which song is this?…).` : '';
  };
  // The toast names the playlist picked (as a new one's "Created “…”" does), so with many of them
  // you can tell which row the tap hit
  // (what the node answers has the collection's count and date as they are now: Add to collection… lists it
  // with them. One no longer in the list, deleted meanwhile, isn't put back: the list is read again)
  const postPlaylistItems = async (plId, body) => {
    const seq = playlistWriteSeq();
    const d = await api('POST', `/playlists/${encodeURIComponent(plId)}/items`, body);
    if (signedOut() || accountForgotten) return d;
    await applyPlaylistSummary(plId, seq, d && d.summary);
    return d;
  };
  const alreadyNote = (d, n) => {
    const a = d && Number(d.already_in);
    return a > 0 ? ` (${a === 1 && n === 1 ? 'already in it' : `${a} already in it`})` : '';
  };
  // The toast after an add has a way to that collection (before, it took Collections › the collection),
  // not when its page is the one open
  const openCollectionAct = (pl) => (pl && pl.id != null && !(state.view === 'playlist' && String(state.viewArg) === String(pl.id))
    ? { label: 'Open collection', run: () => setView('playlist', pl.id) } : null);
  const addToPlaylist = async (pl, tracks, uris) => {
    const to = pl.name ? `“${pl.name}”` : 'collection';
    try {
      const d = await postPlaylistItems(pl.id, uris ? { uris } : { track_ids: tracks.map((t) => t.id) });
      const n = uris ? uris.length : tracks.length;
      toast((n === 1 ? `Added to ${to}` : `${countOf(n, 'songs')} added to ${to}`) + alreadyNote(d, n) + (uris ? '' : stayNote(tracks)), '', openCollectionAct(pl));
    }
    catch (e) { toast(e.message, 'error'); }
  };
  // "Add to playlist" for canonical URLs (Internet Archive files): the same menu, by uris.
  const uriMenu = async (anchor, uris, name, still = null, check = null) => {
    const gen = navGen;
    await readPlaylists();
    if (gen !== navGen || (still && !still()) || signedOut() || accountForgotten) return;
    const chk = check || (uris.length === 1 ? { has_uri: uris[0] } : null);
    return playlistPicker((pl) => addToPlaylist(pl, [], uris), name || 'New collection', async (n) => { try { await createCollectionWith(n, { trackIds: [], uris, note: '' }); } catch (e) { toast(e.message, 'error'); } }, chk ? { check: chk } : {});
  };
  // (head: items before the song's own, e.g. a queue row's name and its Move up / Move down / Remove;
  // live: whether the menu is still wanted once its reads are in, e.g. that queue row still drawn
  // (or the control to open it at instead: the same song's ⋯ on the queue drawn again);
  // guard: wraps each item's action, e.g. a queue row's: nothing for another zone than the page's)
  // With no head of its own, one song's menu is headed by its title, as the same song's ⋯ is in
  // Search, on an album or a collection (itemMenu): a phone's sheet covers the row it was opened from.
  // Runs a row's action (fn) and keeps the keyboard's place across its dialog and redraw: on the row's ⋯, or on
  // the next row when it left the list. Not after a tap or click, nor when the focus went elsewhere meanwhile.
  // The action's own promise is returned: the ⋯ is busy, and its menu in the history, until the request is done,
  // not until a slow page is drawn again (so an action calls render() without waiting for it)
  let menuFocusHold = 0;
  const keepMenuRowFocus = (anchor, opts, fn) => {
    const target = liveMenuAnchor(anchor);
    const gen = navGen; const view = state.view;
    const tid = opts && opts.tid != null ? String(opts.tid) : null;
    const qkey = opts && opts.qkey != null ? opts.qkey : null;
    const artId = opts && opts.artistId != null ? String(opts.artistId) : (target && target.matches && target.matches('[data-artist]') ? target.dataset.artist : null);
    const albId = opts && opts.albumId != null ? String(opts.albumId) : (target && target.matches && target.matches('.tile[data-album]') ? target.dataset.album : null);
    const listBox = target && target.closest ? target.closest('[data-list], #sresults, #favother, #favalbums, #favartists, #albumgrid, #artistlist, #plsongs, #pllocal, #isongs, #srcsongs, #smsongs, #shsongs, #mmlist, .src-tracks, #tagbody, #hsfull, #h-lb, .hbody, [data-svckind="tracks"]') : null;
    const listKey = listBox && listBox.dataset && listBox.dataset.list;
    const listId = listBox && listBox.id;
    const hSec = listBox && listBox.classList && listBox.classList.contains('hbody') ? listBox.closest('[id]') : null;
    const svcLib = listBox && listBox.dataset && listBox.dataset.svckind ? listBox.closest('[data-svclib]') : null;
    const listSel = listKey ? `[data-list="${CSS.escape(listKey)}"]` : listId ? `#${CSS.escape(listId)}` : hSec ? `#${CSS.escape(hSec.id)} .hbody` : svcLib ? `[data-svclib="${CSS.escape(svcLib.dataset.svclib)}"] [data-svckind="tracks"]` : (listBox && listBox.classList && listBox.classList.contains('src-tracks')) ? '.src-tracks' : null;
    const rowSel = '.track[data-i], .srow[data-srow], .list-row[data-ditem], .list-row.mrow';
    const row = target && target.closest ? target.closest(`${rowSel}, [data-qrow]`) : null;
    const visRowIdx = row && listBox ? $$(rowSel, listBox).filter(shown).indexOf(row) : -1;
    const cardSel = artId != null ? '[data-artist]' : albId != null ? '.tile[data-album]' : null;
    const visCardIdx = cardSel && listBox ? $$(cardSel, listBox).filter(shown).indexOf(target) : -1;
    const isQueue = !!(target && target.matches && target.matches('[data-qmore]'));
    const qIdx = isQueue ? Number(target.dataset.qmore) : -1;
    const isSearch = !!(target && target.matches && target.matches('[data-smore]') && (target.closest('#sresults') || view === 'search'));
    const sIdx = isSearch ? $$('#sresults [data-smore]', main).filter(shown).indexOf(target) : -1;
    const act = watchAct(true, 'dialog, .menu');
    const hold = keyedLast;
    if (hold) menuFocusHold++;
    let out;
    try { out = fn(); } catch (e) { if (hold) menuFocusHold--; act.stop(); throw e; }
    const place = async () => {
      try {
        if (!keyedLast) return;
        // (From other services is read after the page is drawn; the page drawn again meanwhile reads it anew)
        for (let p = null; ;) {
          while (lastDrawing && lastDrawing.on) await lastDrawing.done.catch(() => {});
          if (view !== 'favourites' || state.view !== 'favourites' || !state.favOther || state.favOther === p) break;
          p = state.favOther; await p.catch(() => {});
        }
        while (view === 'library' && state.view === 'library' && state.mineSt && state.mineSt.loadP) { const p = state.mineSt.loadP; await p.catch(() => {}); if (!state.mineSt || state.mineSt.loadP === p) break; }
      } finally { if (hold) menuFocusHold = Math.max(0, menuFocusHold - 1); act.stop(); }
      if (!keyedLast || act.acted() || navGen !== gen || !lostFocus()) return;
      const vis = (el) => !!el && !el.disabled && shown(el);
      const rowTarget = (r) => r && ['[data-act="more"]', '[data-smore]', '[data-cmore]', '[data-dmore]', '[data-mmore]', '[data-amore1]', '[data-mdel]', '[data-act="song"]', '[data-ssong]'].map((s) => $(s, r)).find(vis);
      const findVisibleRow = (box) => {
        if (!box) return null;
        const rows = $$(rowSel, box).filter(shown);
        const r = visRowIdx >= 0 && rows.length ? rows[Math.min(visRowIdx, rows.length - 1)] : null;
        return rowTarget(r);
      };
      let to = vis(target) && target.isConnected ? target : null;
      if (!to && !isQueue && tid != null) {
        const tidSel = `[data-tid="${CSS.escape(tid)}"], [data-np="track:${CSS.escape(tid)}"]`;
        const scope = (listSel && $(listSel, main)) || main;
        const atIdx = visRowIdx >= 0 ? $$(rowSel, scope).filter(shown)[visRowIdx] : null;
        const same = (atIdx && atIdx.matches && atIdx.matches(tidSel) && atIdx) || $(tidSel, scope) || (!listSel ? $(tidSel, main) : null);
        if (same) to = rowTarget(same);
      }
      if (!to && cardSel) {
        const scope = (listSel && $(listSel, main)) || main;
        const idSel = artId != null ? `[data-artist="${CSS.escape(artId)}"]` : `.tile[data-album="${CSS.escape(albId)}"]`;
        const same = $(idSel, scope);
        if (vis(same)) to = same;
        else {
          const cards = $$(cardSel, scope).filter(vis);
          if (visCardIdx >= 0 && cards.length) to = cards[Math.min(visCardIdx, cards.length - 1)];
        }
      }
      if (!to && isQueue && state.view === 'queue') {
        const list = state.qDrawn || (isBrowser() ? state.browserQueue : state.queue) || [];
        const qk = (x) => (x && !isBrowser() && x.id != null ? x.id : x);
        const match = qkey != null ? (x) => x && qk(x) === qkey : tid != null ? (x) => x && String(x.track_id ?? trackIdOf(x) ?? '') === tid : null;
        if (match) {
          const j = qIdx >= 0 && match(list[qIdx]) ? qIdx : list.findIndex(match);
          if (j >= 0) { const at = $(`[data-qmore="${j}"]`, main); if (vis(at)) to = at; }
        }
        if (!to) {
          const qs = $$('[data-qmore]', main).filter(vis);
          to = (qIdx >= 0 && qs[Math.min(qIdx, qs.length - 1)]) || qs[qs.length - 1] || ['.empty > .btn', '.page-head h2'].flatMap((s) => $$(s, main)).find(shown);
        }
      }
      if (!to && isSearch && state.view === 'search') {
        const sms = $$('#sresults [data-smore]', main).filter(vis);
        to = (sIdx >= 0 && sms[Math.min(sIdx, sms.length - 1)]) || sms[sms.length - 1] || (shown(search) ? search : null);
      }
      if (!to && view === 'favourites' && state.view === 'favourites') {
        to = listId === 'favother'
          ? (findVisibleRow($('#favother', main)) || ['#favsongs [data-act="more"]', '#favartists [data-artist]', '#favalbums [data-album]', '.empty > .btn', '.page-head h2'].flatMap((s) => $$(s, main)).find(shown))
          : listId === 'favartists'
            ? (['#favsongs [data-act="more"]', '#favother [data-dmore]', '#favalbums [data-album]', '.empty > .btn', '.page-head h2'].flatMap((s) => $$(s, main)).find(shown))
            : listId === 'favalbums'
              ? (['#favartists [data-artist]', '#favsongs [data-act="more"]', '#favother [data-dmore]', '.empty > .btn', '.page-head h2'].flatMap((s) => $$(s, main)).find(shown))
              : (findVisibleRow($('#favsongs', main)) || ['#favother [data-dmore]', '#favartists [data-artist]', '#favalbums [data-album]', '.empty > .btn', '.page-head h2'].flatMap((s) => $$(s, main)).find(shown));
      }
      if (!to && state.view === view) {
        const box = listSel ? $(listSel, main) : null;
        to = findVisibleRow(box) || (target && target.id && vis($(`#${CSS.escape(target.id)}`, main)) ? $(`#${CSS.escape(target.id)}`, main) : null) || ['.empty > .btn', '[data-libup]', '[data-lfav]', '.page-head h2', 'h1'].flatMap((s) => $$(s, main)).find(shown);
      }
      if (!to) { if (state.view === view) focusPage(); return; }
      if (to.tagName === 'H1' || to.tagName === 'H2') focusPage(to);
      else { if (to.matches(UNTAGGED)) keyable(to); to.focus({ preventScroll: true }); }
    };
    Promise.resolve(out).then(place, place);
    return out;
  };
  const TAG_REDRAW_VIEWS = new Set(['item', 'genres', 'tag', 'smart']);
  const redrawAfterTag = (view0 = state.view, gen0 = navGen) => (changed) => {
    if (changed && gen0 === navGen && state.view === view0 && TAG_REDRAW_VIEWS.has(state.view)) return render();
  };
  const trackMenu = async (anchor, tracks, { head, live = () => true, guard = (f) => f, qkey, tracksNow } = {}) => {
    const gen = navGen;
    const pick = takeMenuPick(anchor);
    if (offers('collections')) await readPlaylists();
    await pubkyUser();
    if (gen !== navGen || signedOut() || accountForgotten) { clearMenuPick(anchor, pick); return; }
    if (tracksNow) { const next = tracksNow(); if (next && next.length) tracks = next; }
    const single = tracks.length === 1 ? tracks[0] : null;
    if (!head) head = single ? [{ title: songTitle(single) }] : [];
    let menuTarget = anchor;
    const keepRowFocus = (fn) => keepMenuRowFocus(menuTarget, { tid: single && single.id, qkey }, fn);
    const favItem = single && offers('bookmarks') ? [{ label: isFav(single) ? 'Remove from Bookmarks' : 'Add to Bookmarks', icon: isFav(single) ? 'bookmark-fill' : 'bookmark', run: () => keepRowFocus(async () => { try { const on = isFav(single); const meta = trackFavMeta(single); const refs = on ? trackFavRefs(single) : null; const ok = refs ? await removeFavourites(refs, true, false, meta) : await setFavourite({ track_id: single.id }, !on, true, false, meta); if (ok) { if (['favourites', 'item', 'smart', 'tag'].includes(state.view)) render(); else paintHearts(); } } catch (e) { toast(e.message, 'error'); } }) }] : [];
    // Start radio: from the single track, or from a random track of a set (album page menu).
    // (the radio goes on for the zone whose queue the seed replaced, also when you switch zone while
    // the seed is sent: before, that queue was replaced and its radio silently left off; the toast
    // then names that zone)
    const seeds = tracks.filter((t) => t && trackHasId(t));
    let versionItems = [];
    if (single && single.id != null && single.isrc) {
      try { const vs = await api('GET', `/library/tracks/${single.id}/versions`); versionItems = vs.filter((v) => v.uri).map((v) => ({ label: `Stream from ${v.source.toUpperCase()} (${v.label.replace(/^TIDAL · /, '')})`, icon: 'zone', run: () => playSourceItems([{ uri: v.uri, title: single.title, artist: artists(single), album: single.album ? single.album.title : '', album_id: libAlbumPage(single), duration_ms: single.duration_ms }], true) })); const tv = vs.find((v) => v.source === 'tidal' && /^track:/.test(v.id)); if (tv) versionItems.push({ label: 'Full length in TIDAL\'s player (here)', icon: 'external', run: () => tidalEmbed('tracks', tv.id.replace(/^track:/, ''), single.title) }); } catch { /* no versions */ }
      if (gen !== navGen || signedOut() || accountForgotten) { clearMenuPick(anchor, pick); return; }
    }
    const radioItem = seeds.length && !isBrowser() ? [{ label: 'Start radio', icon: 'radio', run: () => keepRowFocus(async () => { const seed = single || seeds[Math.floor(Math.random() * seeds.length)]; const zid = state.zone; try { if (await playTracks([seed], true) === false) return; await api('PUT', `/zones/${encodeURIComponent(zid)}/radio`, { on: true }); const zs = await api('GET', `/zones/${encodeURIComponent(zid)}`); state.zones[zs.id] = zs; const away = state.zone !== zid; toast(`Radio from “${seed.title}”${away ? ` on ${zs.name || 'the other device'}` : ''}: similar music follows`); if (state.view === 'queue' && !away) render(); } catch (e) { toast(e.message, 'error'); } }) }] : [];
    const nav = single ? [
      // (the song's own page first, as in itemMenu)
      { label: 'Go to song page', icon: 'compass', run: () => setView('item', { kind: 'song', id: trackPageId(single) }) },
      // (a phone without a node has no artist pages: its songs' artists are a search there, one per
      // artist with two or more, as artistCredits gives them no page id)
      ...(goArtists(artistCredits({ ...single, track_id: single.id })) || (phoneMode() && !offers('library') ? (single.artists || []).slice(0, 1).map((a) => ({ label: `Search “${a.name}”`, icon: 'artist', run: () => { search.value = a.name; runSearch(); } }))
        : single.artists && single.artists[0] && single.artists[0].id != null ? [{ label: 'Go to artist', icon: 'artist', run: () => setView('item', { kind: 'artist', id: 'lib-' + single.artists[0].id }) }] : [])),
      ...(single.album && single.album.id != null ? [{ label: 'Go to album', icon: 'disc', run: () => setView('item', { kind: 'album', id: 'lib-' + single.album.id }) }] : []),
    ] : [];
    const items = [
      // The same order and words as a song's ⋯ on its page, an album or search (itemMenu)
      { label: 'Play next', icon: 'playnext', run: () => playTracks(tracks, false, 'next') },
      { label: 'Add to queue', icon: 'plus', run: () => playTracks(tracks, false, 'end') },
      ...(offers('collections') ? [{ label: 'Add to collection…', icon: 'playlist', run: () => keepRowFocus(() => {
        if (single && single.id != null) return pickTrackCollection(single.id, single.title, { skipRead: true });
        const col = collectionItems(tracks.map((t) => (t && typeof t.id === 'number' && t.track_id == null ? { ...t, track_id: t.id, id: trackPageId(t) } : t)));
        if (!col.added) { toast('None of these songs has a link to add yet'); return; }
        const defName = (tracks.length === 1 && tracks[0] ? tracks[0].title : (tracks[0] && tracks[0].album ? tracks[0].album.title : 'New collection')) || 'New collection';
        return playlistPicker((pl) => addCollectionItems(pl, col), defName, async (name) => { try { await createCollectionWith(name, col); } catch (e) { toast(e.message, 'error'); } });
      }) }] : []),
      ...(canTag() ? [{ label: 'Tag…', icon: 'tag', own: true, run: () => keepRowFocus(() => openTagDialog(tracks.length === 1 ? trackTagTarget(tracks[0]) : tracks, single ? songTitle(single) : countOf(tracks.length, 'songs'), { onDone: redrawAfterTag() })) }] : []),
      ...(single && single.id != null ? dlItem('track', single.id, single.title, artists(single)) : []),
      ...(single ? svcDlItems(svcRefOf(single.uri), single.title) : []),
      ...favItem,
      ...radioItem,
      ...nav,
      ...versionItems,
      // The owner's library: edit a song's info on the node (Your library › Node library); taking the song out is last
      ...(single && single.id != null && isOwner() && offers('library-admin') ? [{ label: 'Edit song info…', icon: 'notes', run: () => keepRowFocus(() => editTrackTags(single.id)) }] : []),
      // Phones hide the "Match" chip in song rows (no room), so matching is offered here too
      ...(single && single.id != null && !trackHasId(single) && isOwner() && offers('library-admin') ? [{ label: 'Which song is this?…', icon: 'search', run: () => keepRowFocus(async () => { const gen = navGen; const done = await whichSong(single); if (done) { toast(`Identified: ${songTitle(done)}`); if (navGen === gen) render(); } }) }] : []),
      ...(single && offers('library-admin') && canFixMatch(single) ? [{ label: 'Wrong match?…', icon: 'search', run: () => setView('identify', { fix: [single.id] }) }] : []),
      ...(single && pageLinks() ? [{ label: 'Copy link', icon: 'copy', run: () => copyLink(pathFor('item', { kind: 'song', id: trackPageId(single) })) }] : []),
      ...(tracks.length && tracks.every((t) => t && trackHasId(t)) && state.pubkyUser && !phoneMode() ? [{ label: tracks.length === 1 ? 'Copy to my homeserver' : `Copy ${countOf(tracks.length, 'songs')} to my homeserver`, icon: 'upload', run: () => keepRowFocus(() => startUpload({ track_ids: tracks.map((t) => t.id) })) }] : []),
      // What takes the song out ends the menu, as Clear queue ends Queue's own ⋯
      ...(single && single.id != null && isOwner() && offers('library-admin') ? [{ label: 'Remove from library', icon: 'trash', run: () => keepRowFocus(() => removeFromLibrary(single.id, single.title)) }] : []),
    ];
    const at = live(); if (!at || gen !== navGen || signedOut() || accountForgotten) { clearMenuPick(anchor, pick); return; }
    menuTarget = at instanceof Element ? at : anchor;
    showMenu(menuTarget, [...head, ...items.map((it) => (it.run ? { ...it, run: guard(it.run) } : it))], pick);
  };
  const BAND_KINDS = ['peaking', 'low_shelf', 'high_shelf', 'low_pass', 'high_pass'];
  // How a zone gets DSD: only what the node can do. (Its setting has a fourth value, to_pcm, which
  // the engine refuses: "DSD to PCM conversion is not implemented yet". It is not offered; a zone
  // saved with it shows that, and that its DSD files won't play, until another is chosen.)
  const DSD_MODES = [['auto', 'Automatic'], ['native', 'Native DSD'], ['do_p', 'DoP']];
  const dspEditor = (zone, cfg) => `<div class="card dsp" style="margin-top:12px"><div class="section-head"><h3>DSP · ${esc(zone.name)}</h3><span class="muted small">Every stage shows in the signal path; defaults keep the path bit-perfect.</span></div>
    <div class="dsp-grid">
      <label><span>Headroom (dB)</span><input class="input" id="d-headroom" type="number" step="0.5" min="-30" max="0" value="${cfg.headroom_db ?? ''}" placeholder="off"></label>
      <label><span>Software volume (dB)</span><input class="input" id="d-volume" type="number" step="0.5" min="-60" max="0" value="${cfg.volume_db ?? ''}" placeholder="off"></label>
      <label><span>Volume limit (dB)</span><input class="input" id="d-maxvol" type="number" step="0.5" min="-90" max="0" value="${cfg.max_volume_db ?? ''}" placeholder="none" title="Every volume request for this zone, hardware or software, is capped here"></label>
      <label><span>Loudness (ReplayGain)</span><select class="input" id="d-loudness">${['off', 'track', 'album'].map((v) => `<option value="${v}" ${cfg.loudness === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label><span id="d-dsdlabel">DSD</span><select class="input" id="d-dsd"${cfg.dsd_mode === 'to_pcm' ? ' aria-labelledby="d-dsdlabel" aria-describedby="d-dsdnote"' : ''}>${[...DSD_MODES, ...(cfg.dsd_mode === 'to_pcm' ? [['to_pcm', 'To PCM (not possible yet)']] : [])].map(([v, l]) => `<option value="${v}" ${cfg.dsd_mode === v ? 'selected' : ''}>${l}</option>`).join('')}</select>${cfg.dsd_mode === 'to_pcm' ? '<span class="warn-text small" id="d-dsdnote">DSD files won’t play on this zone: the node can’t turn DSD into PCM yet. Choose another.</span>' : ''}</label>
      <label class="check"><input type="checkbox" id="d-dither" ${cfg.dither ? 'checked' : ''}> TPDF dither when reducing bit depth</label>
      <label class="check"><input type="checkbox" id="d-resample" ${cfg.resample ? 'checked' : ''}> Resample when the output cannot take the rate (shown as Lossy)</label>
      <label class="check"><input type="checkbox" id="d-cf" ${cfg.crossfeed && cfg.crossfeed.enabled !== false ? 'checked' : ''}> Headphone crossfeed</label>
      <div class="cf-fields"><label><span>Level (dB)</span><input class="input" id="d-cf-level" type="number" step="0.5" value="${cfg.crossfeed ? cfg.crossfeed.level_db : -6}"></label><label><span>Cutoff (Hz)</span><input class="input" id="d-cf-cutoff" type="number" step="50" value="${cfg.crossfeed ? cfg.crossfeed.cutoff_hz : 700}"></label><label><span>Delay (µs)</span><input class="input" id="d-cf-delay" type="number" step="10" value="${cfg.crossfeed ? cfg.crossfeed.delay_us : 300}"></label></div>
    </div>
    <h3 style="margin-top:14px">Parametric EQ</h3>
    <div class="eq" id="eq">${(cfg.eq || []).map((b, i) => eqRow(b, i)).join('')}</div>
    <div class="actions" style="margin-top:8px"><button class="btn sm" id="eq-add">${icon('plus')} Add band</button></div>
    <div class="actions" style="margin-top:14px"><button class="btn primary" id="d-save">Save</button><button class="btn" id="d-reset">Reset to bit-perfect</button><button class="btn ghost" id="d-close">Close</button></div></div>`;
  const eqRow = (b, i) => `<div class="eq-row" data-i="${i}"><label><span>Type</span><select class="input eq-kind">${BAND_KINDS.map((k) => `<option value="${k}" ${b.kind === k ? 'selected' : ''}>${k.replace('_', ' ')}</option>`).join('')}</select></label><label><span>Hz</span><input class="input eq-freq" type="number" min="10" max="22000" step="1" value="${b.freq_hz}"></label><label><span>dB</span><input class="input eq-gain" type="number" min="-24" max="24" step="0.5" value="${b.gain_db ?? 0}"></label><label><span>Q</span><input class="input eq-q" type="number" min="0.1" max="20" step="0.1" value="${b.q ?? 0.7071}"></label><label class="check small"><input type="checkbox" class="eq-on" ${b.enabled !== false ? 'checked' : ''}> on</label><button class="icon-btn eq-del" title="Remove band" aria-label="Remove band">${icon('close')}</button></div>`;
  const bindDspEditor = (zoneId, cfg) => {
    const num = (id) => { const v = $(id).value.trim(); return v === '' ? null : Number(v); };
    const collect = () => ({
      ...cfg,
      headroom_db: num('#d-headroom'), volume_db: num('#d-volume'), max_volume_db: num('#d-maxvol'), loudness: $('#d-loudness').value, dsd_mode: $('#d-dsd').value,
      dither: $('#d-dither').checked, resample: $('#d-resample').checked,
      crossfeed: $('#d-cf').checked ? { level_db: Number($('#d-cf-level').value), cutoff_hz: Number($('#d-cf-cutoff').value), delay_us: Number($('#d-cf-delay').value), enabled: true } : null,
      eq: $$('#eq .eq-row').map((r) => ({ kind: $('.eq-kind', r).value, freq_hz: Number($('.eq-freq', r).value), gain_db: Number($('.eq-gain', r).value), q: Number($('.eq-q', r).value), enabled: $('.eq-on', r).checked })),
    });
    const bindRows = () => $$('#eq .eq-del').forEach((b) => b.onclick = () => { b.closest('.eq-row').remove(); });
    bindRows();
    $('#eq-add').onclick = () => { $('#eq').insertAdjacentHTML('beforeend', eqRow({ kind: 'peaking', freq_hz: 1000, gain_db: 0, q: 1.0, enabled: true }, $$('#eq .eq-row').length)); bindRows(); };
    $('#d-save').onclick = async () => { const sent = $$('#dspbox input').map((i) => [i, i.value]); try { await api('PUT', `/zones/${encodeURIComponent(zoneId)}/dsp`, collect()); sent.forEach(([i, v]) => { i.defaultValue = v; }); toast('DSP saved; applies from the next song'); } catch (e) { toast(e.message, 'error'); } };
    $('#d-reset').onclick = async () => { try { await api('DELETE', `/zones/${encodeURIComponent(zoneId)}/dsp`); toast('DSP reset'); render(); } catch (e) { toast(e.message, 'error'); } };
    $('#d-close').onclick = () => { state.dspOpen = null; render(); };
    $('#d-dsd').onchange = () => { const sel = $('#d-dsd'); const n = $('#d-dsdnote'); if (!n) return; const on = sel.value === 'to_pcm'; n.hidden = !on; if (on) sel.setAttribute('aria-describedby', 'd-dsdnote'); else sel.removeAttribute('aria-describedby'); }; // (a hidden note is still read through aria-describedby: it goes with it)
  };
  // "New releases from your artists": release groups MusicBrainz lists for tagged artists.
  const newReleasesSection = (nr) => {
    if (!nr || !nr.artists_total) return '';
    const sub = nr.refreshing ? `checking ${nr.artists_checked} of ${countOf(nr.artists_total, 'artists')}…` : `${nr.artists_checked} of ${nr.artists_total} tagged artists checked`;
    const rows = nr.items.slice(0, 12).map((r) => `<div class="list-row"><div class="grow"><div class="name">${esc(r.title)} <span class="muted small">${esc(r.kind)}</span></div><div class="sub">${esc(r.artist)} · ${esc(r.first_release_date)}</div></div>${r.in_library ? `<button class="btn ghost small" data-album="${r.in_library.id}">In library</button>` : `<a class="btn ghost small" href="${esc(webUrl(r.url))}" target="_blank" rel="noopener">MusicBrainz</a>`}</div>`).join('');
    return `<section class="section"><div class="section-head"><h3>New releases from your artists</h3><span class="muted small">${sub}</span>${nr.refreshing ? '' : `<button class="link" id="nrrefresh">Refresh</button>`}</div>${rows ? `<div class="list">${rows}</div>` : `<p class="muted">Nothing from the last year yet${nr.artists_checked < nr.artists_total ? ' (still checking)' : ''}.</p>`}</section>`;
  };
  const albumGrid = (albums) => `<div class="grid">${albums.map(tile).join('')}</div>`;
  // An artist the same way wherever a list of them shows (Library › Artists, Bookmarks): initials, name and how
  // much of them is here. A click opens the artist (the page's [data-artist] binding); a right click has
  // Bookmarks and Tag….
  const artistRow = (a) => `<div class="list-row clickable" data-artist="${a.id}"${a.mbid ? ` data-mbid="${esc(a.mbid)}"` : ''}><div class="avatar" style="background:hsl(${hue(a.name)} 35% 28%)">${esc(initials(a.name))}</div><div class="grow"><div class="name">${esc(a.name)}</div><div class="sub">${[a.albums ? countOf(a.albums, 'albums') : '', a.tracks != null ? countOf(a.tracks, 'songs') : ''].filter(Boolean).join(' · ')}</div></div>${icon('chevron', 'ic right')}</div>`;
  const artistElFav = (el) => !!el.closest('#favartists') || !!((state.favArtistIds && state.favArtistIds.has(Number(el.dataset.artist))) || (state.favUris && (state.favUris.has(`artist:${el.dataset.artist}`) || (el.dataset.mbid && state.favUris.has(`https://musicbrainz.org/artist/${el.dataset.mbid}`)))));
  const albumElFav = (el) => !!el.closest('#favalbums') || albumFav({ id: Number(el.dataset.album), release_mbid: el.dataset.mbid || null, release_group_mbid: el.dataset.rgmbid || null });
  let cardMenuSeq = 0;
  const cardMenuCaps = (kind) => {
    const signed = !signedOut() && !accountForgotten;
    const hasColCap = can('collections') || can('owner_music');
    return {
      tag: canTag(),
      bm: signed && hasColCap && offers('bookmarks'),
      col: kind === 'album' && signed && hasColCap && offers('collections') && offers('library') && can('library'),
    };
  };
  const openCardMenu = async (el, kind, id, title, goItem) => {
    const { tag, bm: canBm, col: canCol } = cardMenuCaps(kind);
    if (!tag && !canBm && !canCol) return;
    const gen = navGen; const seq = ++cardMenuSeq;
    const fl = canBm ? ensureFavourites() : null;
    if (fl) {
      await fl;
      if (seq !== cardMenuSeq || gen !== navGen || !el.isConnected || signedOut() || accountForgotten) return;
    }
    const faved = canBm && (kind === 'artist' ? artistElFav(el) : albumElFav(el));
    const target = kind === 'artist' ? { artist_id: id } : { album_id: id };
    const focusOpts = kind === 'artist' ? { artistId: id } : { albumId: id };
    const cachedMeta = favMetaCache.get(kind === 'album' ? `album:${id}` : `artist:${id}`);
    const albArtist = kind === 'album'
      ? ((Array.isArray(state.albums) && state.albums.find((a) => a && Number(a.id) === Number(id))?.album_artist) || (cachedMeta && cachedMeta.artist) || '')
      : '';
    const meta = kind === 'album'
      ? favMeta({ title, artist: albArtist, image: `/v1/library/albums/${id}/cover`, kind: 'album' })
      : favMeta({ title, kind: 'artist' });
    const undoOpts = kind === 'album' ? { cardAlbumId: id, noun: 'albums' } : { cardArtistId: id, noun: 'artists' };
    // An album that needs a MusicBrainz match before it can be tagged: Tag…'s dialog leads to matching it,
    // where its page's Match goes (its songs are read when that is pressed; the dialog shows it only then)
    const matchAlbum = kind === 'album' && isOwner() && offers('library-admin') ? { label: 'Match this album', tracks: async () => ((await api('GET', `/library/albums/${id}/tracks`)).tracks || []).map((t) => t.id) } : null;
    const toggleFav = async () => {
      if (kind === 'album' && faved) {
        const relUri = el.dataset.mbid ? `https://musicbrainz.org/release/${el.dataset.mbid}` : null;
        const rgUri = el.dataset.rgmbid ? `https://musicbrainz.org/release-group/${el.dataset.rgmbid}` : null;
        const hasRg = !!(rgUri && state.favUris && state.favUris.has(rgUri));
        const hasLocalOrRel = !!(el.closest('#favalbums') || (state.favAlbumIds && state.favAlbumIds.has(Number(id))) || (state.favUris && (state.favUris.has(`album:${id}`) || (relUri && state.favUris.has(relUri)))));
        if (hasRg && hasLocalOrRel) {
          return removeFavourites([target, { uri: rgUri }], true, false, meta, undoOpts);
        }
        if (hasRg) return setFavourite({ uri: rgUri }, false, true, false, meta, undoOpts);
      }
      return setFavourite(target, !faved, true, false, meta, faved ? undoOpts : null);
    };
    showMenu(el, [
      { title },
      goItem,
      ...(canCol ? [{
        label: 'Add to collection…',
        icon: 'playlist',
        run: () => keepMenuRowFocus(el, focusOpts, async () => {
          const gen0 = navGen;
          const cardSeq0 = cardMenuSeq;
          const menuSeq0 = anyMenuSeq;
          const stale = () => gen0 !== navGen || cardSeq0 !== cardMenuSeq || menuSeq0 !== anyMenuSeq || !menuEl.hidden || !!$('dialog[open]') || signedOut() || accountForgotten;
          let r;
          try {
            [r] = await Promise.all([api('GET', `/library/albums/${id}/tracks`), readPlaylists(), pubkyUser()]);
          } catch (er) { if (!stale()) toast(er.message, 'error'); return; }
          if (stale()) return;
          const tracks = ((r && Array.isArray(r.tracks)) ? r.tracks : []).map((t) => (t && typeof t.id === 'number' && t.track_id == null ? { ...t, track_id: t.id, id: trackPageId(t) } : t));
          const albUri = el.dataset.mbid ? `https://musicbrainz.org/release/${el.dataset.mbid}` : el.dataset.rgmbid ? `https://musicbrainz.org/release-group/${el.dataset.rgmbid}` : null;
          const col = collectionItems(tracks, albUri);
          if (!col.added) { toast('None of these songs has a link to add yet'); return; }
          const colCheck = col.trackIds.length === 1 ? { has_track_id: col.trackIds[0] } : col.uris.length === 1 ? { has_uri: col.uris[0] } : null;
          return playlistPicker((pl) => addCollectionItems(pl, col), title || 'New collection', async (name) => { try { await createCollectionWith(name, col); } catch (er) { toast(er.message, 'error'); } }, colCheck ? { check: colCheck } : {});
        }),
      }] : []),
      ...(canBm ? [{
        label: faved ? 'Remove from Bookmarks' : 'Add to Bookmarks',
        icon: faved ? 'bookmark-fill' : 'bookmark',
        run: () => keepMenuRowFocus(el, focusOpts, async () => {
          try {
            if (await toggleFav()) {
              if (state.view === 'favourites' || (kind === 'album' && state.view === 'albums' && listPref('albums').fav)) await render();
            }
          } catch (er) { toast(er.message, 'error'); }
        }),
      }] : []),
      ...(tag ? [{ label: 'Tag…', icon: 'tag', own: true, run: () => keepMenuRowFocus(el, focusOpts, () => openTagDialog(target, title, { match: matchAlbum, onDone: redrawAfterTag() })) }] : []),
    ]);
  };
  const bindArtistRows = (box) => $$('[data-artist]', box).forEach((el) => {
    el.onclick = () => setView('artist', Number(el.dataset.artist));
    el.oncontextmenu = (e) => {
      const mc = cardMenuCaps('artist');
      if (!mc.tag && !mc.bm) return;
      e.preventDefault();
      if (isTouchContext(e)) haptic('long_press');
      const id = Number(el.dataset.artist);
      const title = $('.name', el)?.textContent || 'Artist';
      openCardMenu(el, 'artist', id, title, { label: 'Go to artist', icon: 'artist', run: () => setView('artist', id) });
    };
  });
  const strip = (title, albums, more) => (!albums || !albums.length) ? '' : `<section class="section"><div class="section-head"><h3>${esc(title)}</h3>${more ? `<button class="link" data-more="${more}">See all</button>` : ''}</div><div class="strip">${albums.map(tile).join('')}</div></section>`;
  const bindTiles = () => {
    // Only library album tiles (tile()): other grids' tiles carry a list index in data-tileplay and
    // bind their own Play before this runs after every page.
    $$('.tile[data-album] [data-tileplay]', main).forEach((p) => p.onclick = (e) => {
      e.stopPropagation();
      const tile = p.closest('.tile[data-album]');
      return readAndPlay(tile ? tile.getAttribute('title') : '', (signal) => api('GET', `/library/albums/${p.dataset.tileplay}/tracks`, undefined, signal ? { signal } : {}), (r, ask, turn, gen, libGen) => playTracks(r.tracks, true, 'end', { ask, gen, libGen, ...(turn ? { turn } : {}) }));
    });
    $$('.tile[data-album]', main).forEach((el) => {
      el.onclick = () => setView('album', Number(el.dataset.album));
      el.oncontextmenu = (e) => {
        const mc = cardMenuCaps('album');
        if ((!mc.tag && !mc.bm && !mc.col) || e.target.closest('[data-tileplay]')) return;
        e.preventDefault();
        if (isTouchContext(e)) haptic('long_press');
        const id = Number(el.dataset.album);
        const title = el.getAttribute('title') || 'Album';
        openCardMenu(el, 'album', id, title, { label: 'Go to album', icon: 'disc', run: () => setView('album', id) });
      };
    });
    $$('[data-more]', main).forEach((b) => b.onclick = () => setView(b.dataset.more));
  };
  // Discover rows: a Pinakes card joined to the library. Play what you own, else the service page the node can stream, else "Play on…".
  // Songs and more from other services (Favourites): the kind ends the row, as on Sources' lists
  // ("album", "song", never the describer's "other"), and an album's Play says it is the album. On a
  // phone it stays in the line under the title: next to a plays chip a row-end word left the
  // title no room.
  const discoverRowHtml = (it, i) => {
    const kind = it.kind && it.kind !== 'other' ? homeKind(it) : '';
    const plays = playsChip(it);
    const label = itemName(it);
    const hint = it.title || it.uri;
    const lead = it.image
      ? `<span class="thumbwrap"><span class="thumb mono" aria-hidden="true" style="background:linear-gradient(135deg, hsl(${hue(hint)} 38% 30%), hsl(${(hue(hint) + 40) % 360} 42% 18%))">${esc(initials(it.title || 'M'))}</span><img class="thumb" src="${esc(imgSrc(it.image))}" alt="" loading="lazy" data-err="remove"></span>`
      : `<div class="avatar" style="background:hsl(${hue(hint)} 35% 28%)">${esc(initials(it.title || 'M'))}</div>`;
    const subParts = [it.artist, it.kind !== 'album' ? it.album : null, !it.title && !it.gone ? it.error : null, it.loading ? 'Loading\u2026' : null, it.group_size ? `on ${it.group_size} services` : null, it.taggers ? `${it.taggers} tagger${it.taggers === 1 ? '' : 's'}` : null].filter(Boolean);
    const badgeSite = it.site ? siteName(it.site) : (it.plays_from && it.plays_from.label) || '';
    return `<div class="list-row clickable${plays ? ' has-plays' : ''}" data-ditem="${i}"${it.uri ? ` data-uri="${esc(it.uri)}"` : ''} tabindex="0" role="button">${lead}<div class="grow"><div class="name">${esc(label)} ${badgeSite ? `<span class="src-badge">${esc(badgeSite.toUpperCase())}</span>` : ''}${it.in_library ? '<span class="pill ok">in library</span>' : ''}</div><div class="sub">${esc(subParts.join(' \u00b7 '))}${kind ? `<span class="subkind">${subParts.length ? ' \u00b7 ' : ''}${esc(kind)}</span>` : ''}</div></div>${kind ? `<span class="muted small rowkind">${esc(kind)}</span>` : ''}${plays}<span class="row-actions"><button class="icon-btn" data-dplay="${i}" title="Play" aria-label="Play ${it.kind === 'album' ? 'the album ' : ''}${esc(label)}">${icon('play')}</button><button aria-haspopup="menu" aria-expanded="false" class="icon-btn" data-dmore="${i}" title="More" aria-label="More for ${esc(label)}">${icon('more')}</button></span></div>`;
  };
  const discoverRows = (items) => `<div class="list">${items.map(discoverRowHtml).join('')}</div>`;
  // Charts and search as artwork tiles (Roon-style), with the same play/menu actions as the rows.
  // Service marks for badges: simple monochrome glyphs in the spirit of each
  // service's logo (no trademarked artwork copied), a note for the rest.
  const SERVICE_GLYPHS = {
    tidal: '<path d="M4 8l4-4 4 4-4 4zm8 0l4-4 4 4-4 4zm-4 8l4-4 4 4-4 4z"/>',
    spotify: '<path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm4.4 14.4a.7.7 0 0 1-1 .3c-2.6-1.6-5.9-2-9.8-1.1a.7.7 0 0 1-.3-1.4c4.2-1 7.9-.5 10.8 1.3.3.2.4.6.3.9zm1.2-2.8a.9.9 0 0 1-1.2.3c-3-1.8-7.5-2.4-11-1.3a.9.9 0 0 1-.5-1.7c4-1.2 9-.6 12.4 1.5.4.3.5.8.3 1.2zm.1-2.9C14.1 8.6 8.3 8.4 4.9 9.4a1 1 0 0 1-.6-2c3.9-1.2 10.4-1 14.5 1.5a1 1 0 0 1-1.1 1.8z"/>',
    deezer: '<path d="M2 15h4v3H2zm5 0h4v3H7zm5 0h4v3h-4zm5 0h4v3h-4zM7 11h4v3H7zm5 0h4v3h-4zm5 0h4v3h-4zm-5-4h4v3h-4zm5 0h4v3h-4zm0-4h4v3h-4z"/>',
    youtube: '<path d="M21.6 7.2a2.5 2.5 0 0 0-1.8-1.8C18.3 5 12 5 12 5s-6.3 0-7.8.4A2.5 2.5 0 0 0 2.4 7.2 26 26 0 0 0 2 12a26 26 0 0 0 .4 4.8 2.5 2.5 0 0 0 1.8 1.8C5.7 19 12 19 12 19s6.3 0 7.8-.4a2.5 2.5 0 0 0 1.8-1.8A26 26 0 0 0 22 12a26 26 0 0 0-.4-4.8zM10 15V9l5.2 3z"/>',
    soundcloud: '<path d="M2 13h1.5v4H2zm2.5-2H6v6H4.5zm2.5-2h1.5v8H7zm2.5-1H11v9H9.5zm2.5-2h1.5v11H12zm3-1h3a4 4 0 0 1 0 8h-3z"/>',
    bandcamp: '<path d="M2 18l6-12h14l-6 12z"/>',
    amazonmusic: '<path d="M3 13c5 3.5 13 3.5 18 0l-1 2.5c-5 3-11 3-16 0zM19 15l2-1 0 3zM9 4h2v8H9zm4 0h2v8h-2z"/>',
    applemusic: '<path d="M16 3v11.5a3.5 3.5 0 1 1-2-3.2V7.2l-5 1.4v7.9A3.5 3.5 0 1 1 7 13.3V5.3z"/>',
    audius: '<path d="M12 3l9 17h-4.5L12 11l-4.5 9H3z"/>',
    jellyfin: '<path d="M12 3c-2.5 0-9.5 13-8.5 15S20.5 20 20.5 18 14.5 3 12 3zm0 6c1.2 0 4.5 6.3 4 7.3S8.4 17.3 8 16.3 10.8 9 12 9z"/>',
    jamendo: '<path d="M13 3h4v11.5a5.5 5.5 0 1 1-11 0h4a1.5 1.5 0 0 0 3 0z"/>',
    archive: '<path d="M3 20h18v2H3zM4 9h2v9H4zm4 0h2v9H8zm4 0h2v9h-2zm4 0h2v9h-2zm4 0h1v9h-1zM2 7l10-5 10 5v1H2z"/>',
    qobuz: '<path d="M12 3a8 8 0 1 0 4.9 14.3l2.4 2.4 1.4-1.4-2.4-2.4A8 8 0 0 0 12 3zm0 2.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11z"/>',
    musicbrainz: '<path d="M12 2l9 5v10l-9 5-9-5V7zm-1 4.5L6 9v6l5 2.5zm2 0v11l5-2.5V9z"/>',
    podcasts: '<path d="M12 3a9 9 0 0 0-9 9 9 9 0 0 0 4.5 7.8l1-1.7A7 7 0 0 1 5 12a7 7 0 1 1 10.5 6.1l1 1.7A9 9 0 0 0 21 12a9 9 0 0 0-9-9zm0 4a5 5 0 0 0-5 5c0 1.7.8 3.2 2.1 4.1l1.1-1.6a3 3 0 1 1 3.6 0l1.1 1.6A5 5 0 0 0 17 12a5 5 0 0 0-5-5zm0 3a2 2 0 1 0 1.3 3.5l-1.3 6.5 1.3-6.5A2 2 0 0 0 12 10z"/>',
    radio: '<path d="M4 10a8 8 0 0 1 16 0h-2a6 6 0 0 0-12 0zm3 0a5 5 0 0 1 10 0h-2a3 3 0 0 0-6 0zm5 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm-6 7h12v2H6z"/>',
    library: '<path d="M4 4h16v3H4zm0 5h16v3H4zm0 5h10v3H4zm12 0h4v3h-4z"/>',
  };
  const serviceKey = (site) => String(site || '').toLowerCase().replace(/[^a-z]/g, '').replace(/^youtubemusic$/, 'youtube').replace(/^internetarchive$/, 'archive').replace(/^internetradio$/, 'radio');
  // An address is a service's only when srcSvc says so: a dotted host it doesn't name (sound.cloud,
  // you.tube) keeps the plain note, not the look-alike service's glyph; so does a name with a port
  // srcSvc doesn't give to a service (spotify:8080, tidal2:80), and a name with digits (tidal2)
  const svcIcon = (site) => { const k = srcSvc(site); const g = Object.prototype.hasOwnProperty.call(SERVICE_GLYPHS, k) && SERVICE_GLYPHS[k]; return `<svg viewBox="0 0 24 24" aria-hidden="true">${g || '<path d="M9 3v12.3A3.5 3.5 0 1 0 11 18.5V7h6V3z"/>'}</svg>`; };
  const svcBadge = (site, extra = '') => site ? `<span class="src-badge ico${extra ? ' ' + extra : ''}" title="${esc(site)}">${svcIcon(site)}</span>` : '';
  // A service we can name on a cover: the library, or one with an accent or a glyph. Not a
  // MusicBrainz or Pubky page (nothing plays from those) and not a plain link.
  const knownSvc = (k) => (k && k !== 'musicbrainz' && (k === 'library' || Object.prototype.hasOwnProperty.call(SRC_ACCENT, k) || Object.prototype.hasOwnProperty.call(SERVICE_GLYPHS, k)) ? k : null);
  // The provider badge on a cover (owner, 2026-10-29): where this plays from, in the cover's bottom
  // left corner. The service's glyph in its own colour on a dark disc with a light ring, so it reads
  // on light and dark covers; our own files get a white glyph. Absolute over the cover (no layout
  // shift) and named for screen readers: "From TIDAL".
  // Inside a button (a tile, the player bar's art) the badge is decoration (`quiet`): the button's
  // name would otherwise start with "From …"; coverFrom() adds the words at the end of the button.
  const coverBadge = (svc, quiet = false) => {
    const k = knownSvc(svc === 'library' ? 'library' : srcSvc(svc)); if (!k) return '';
    const name = k === 'library' ? 'your library' : srcName(k); const a = SRC_ACCENT[k];
    return `<span class="src-badge ico cover"${quiet ? ' aria-hidden="true"' : ` role="img" aria-label="From ${esc(name)}"`} title="From ${esc(name)}"${a ? ` style="--svc:${a[1]}"` : ''}>${svcIcon(k)}</span>`;
  };
  const coverFrom = (svc) => { const k = knownSvc(svc === 'library' ? 'library' : srcSvc(svc)); return k ? `<span class="sr-only">, from ${esc(k === 'library' ? 'your library' : srcName(k))}</span>` : ''; };
  // Where a row, tile or queue item plays from: what it says itself (a service, a source, a site, a
  // "plays from" answer), else its library id, else the service in its id or uri.
  const coverSvc = (x) => {
    // (a song that can't play here plays from nowhere: no "From Spotify" beside "Not on your connected services")
    if (!x || x.unavailable) return null;
    const said = x.service || x.site || (typeof x.source === 'string' ? x.source : null) || x._svc || (x.plays && x.plays.service);
    const k = said && knownSvc(srcSvc(said)); if (k) return k;
    if (x.track_id != null) return 'library';
    const id = String(x.id || ''); if (/^lib-/.test(id)) return 'library';
    let m = /^([a-z]+)-/.exec(id); if (m && knownSvc(m[1])) return m[1];
    const u = String(x.uri || x.page || x.url || ''); if (/^track:\d+$/.test(u)) return 'library';
    // 'tidal:…' or an id 'tidal-41' (as svcOfItem), not a host 'spotify-1.com/x' or a server's
    // name and port 'spotify:8080/x'
    m = /^([a-z]+)(?::(?!\d+\/)|-[^./:]+$)/.exec(u); if (m && !/^https?$/.test(m[1])) return knownSvc(m[1]);
    if (/^https?:/.test(u)) return knownSvc(urlSvc(u)); // (with its port: http://spotify:8080/x is that server)
    return null;
  };
  // Now playing: the node's own word on the service once it carries it (#94), else the item.
  // (the app's own player reads every song from the app's or node's server and only says "stream": the song's address says whose it is)
  const npSvc = (np) => { const said = np && np.format && np.format.service; return said && said !== 'stream' ? srcSvc(said) : coverSvc(np && np.item) || (said ? srcSvc(said) : null); };
  // A row's name: the title, never a URL ("Untitled on TIDAL" when unknown; a library song's,
  // track:<id>, is "Untitled", as on Songs). With no site (a queue item), the service is the one in
  // its id or address (tidal:…, plex:…), so "another service" is only for an address we can't name.
  // A site the node gives as a bare host ("soundcloud.com") reads as the service's name too.
  const untitledOn = (it) => { const k = coverSvc(it) || (/^([a-z]+)(?::(?!\d+\/)|-[^./:]+$)/.exec(String(it.uri || '')) || [])[1]; return k === 'library' ? '' : (k && k !== 'musicbrainz' && SERVICE_NAMES[k]) || null; };
  const siteName = (site) => {
    const raw = String(site || '').trim();
    if (!raw) return site;
    const k = srcSvc(raw);
    if (k === 'library' || /^(this ?phone|your ?library)$/i.test(raw)) return '';
    return (k && SERVICE_NAMES[k]) || site;
  };
  const itemName = (it) => {
    if (it.title) return it.title;
    if (it.loading) return 'Loading name\u2026';
    if (it.gone) {
      const on = it.site ? siteName(it.site) : untitledOn(it);
      return on ? `No longer on ${on}` : 'No longer available';
    }
    if (it.error) {
      const on = it.site ? siteName(it.site) : untitledOn(it);
      return on ? `Couldn\u2019t load name on ${on}` : 'Couldn\u2019t load name';
    }
    if (/^track:/.test(it.uri || '')) return 'Untitled';
    const on = it.site ? siteName(it.site) : untitledOn(it);
    return on === '' ? 'Untitled' : `Untitled on ${on || 'another service'}`;
  };
  // Describe music URLs that are not in the library (favourites, playlists, history).
  const fallbackKind = (u) => (noPageHere(u) ? 'other' : discoverLinkKind(u));
  const describeFailItems = (uris, msg) => uris.map((u) => {
    const svc = serviceOfUrl(u);
    return {
      uri: u, page: u, title: null, site: svc ? SERVICE_NAMES[svc] || svc : null,
      also_on: [], kind: fallbackKind(u), stop: true,
      error: msg || (isOffline() ? 'Offline \u2014 name couldn\u2019t be loaded' : 'Name couldn\u2019t be loaded'),
    };
  });
  const describe = async (uris, opts = {}) => {
    if (!uris.length) return [];
    try {
      const body = opts && opts.cachedOnly ? { uris, cached_only: true } : { uris };
      return (await api('POST', '/discover/describe', body) || []).map((it) => (!it.kind || it.kind === 'other' ? { ...it, kind: fallbackKind(it.uri || it.page) } : it));
    } catch (e) {
      return describeFailItems(uris, isOffline() ? 'Offline \u2014 name couldn\u2019t be loaded' : (e && e.message) || 'Name couldn\u2019t be loaded');
    }
  };
  // A source's state for its tab's dot: connected, not set up, an error, or switched off.
  const srcState = (x) => {
    if (!x.enabled) return { cls: 'off', label: 'Turned off', long: 'Turned off.' };
    if (x.network_untrusted || x.status === 'network_untrusted') return { cls: 'warn', label: 'Network check', long: 'Plain http:// server paused until you confirm this is your network.' };
    const st = String(x.status || '');
    if (st === 'ready' || /^signed in\b/.test(st)) return { cls: 'ok', label: 'Connected', long: st === 'signed in' ? 'Signed in.' : st === 'ready' ? 'Ready.' : st.charAt(0).toUpperCase() + st.slice(1) + '.' };
    if (st === 'previews') return { cls: 'ok', label: 'Connected', long: '30-second previews, no account needed.' };
    if (/^browser\b/.test(st)) return { cls: 'ok', label: 'Ready', long: `Plays ${hereOnly()}, in YouTube\u2019s own player${/zones/.test(st) ? ', and on the speakers through yt-dlp' : ''}.${/search/.test(st) ? ' Search uses your YouTube Data API key.' : ''}` };
    if (st === 'needs_config' || /^not configured/.test(st) || st === 'needs sign-in') return { cls: 'none', label: 'Not set up', long: st === 'needs sign-in' ? 'Not signed in yet.' : phoneMode() ? 'Not set up on this phone yet.' : 'Not set up on this node yet.' };
    if (/^ready\b/.test(st)) return { cls: 'ok', label: 'Ready', long: st.charAt(0).toUpperCase() + st.slice(1) + '.' };
    // Only a real failure is red; any other note is shown as it is
    if (/error|fail|expired|refused|revoked|unreachable|broken|\bproblem\b/i.test(st)) return { cls: 'bad', label: 'Problem', long: st };
    return { cls: 'none', label: 'Not set up', long: st };
  };
  // Sources switched off disappear from the sidebar and search scopes too.
  const applySourcesOff = () => {
    const off = new Set((state.sources || []).filter((x) => x.enabled === false).map((x) => x.id));
    $$('.nav-item[data-view]').forEach((b) => { if (b.dataset.view !== 'sources') b.hidden = off.has(b.dataset.view); });
    if (state.searchScope && off.has(state.searchScope)) state.searchScope = 'everywhere';
  };
  // Keep a /sources answer only when no source toggle or play-order write happened since it started.
  const loadSources = async () => {
    const gen = state.svcRankGen || 0;
    const list = await api('GET', '/sources');
    if (gen === (state.svcRankGen || 0)) { state.sources = list; applySourcesOff(); return true; }
    return false;
  };
  const FEATURE_WORDS = { search: 'Search', play: 'Plays on your zones', connect: 'Plays on its own devices', artists: 'Artist pages', library: 'Your library', playlists: 'Your playlists', downloads: 'Downloads what you bought', lyrics: 'Lyrics', scrobble: 'Reports your plays' };
  const SERVICE_NAMES = { tidal: 'TIDAL', qobuz: 'Qobuz', soundcloud: 'SoundCloud', bandcamp: 'Bandcamp', deezer: 'Deezer', spotify: 'Spotify', jamendo: 'Jamendo', subsonic: 'your server', jellyfin: 'Jellyfin', plex: 'Plex', podcasts: 'Podcasts', radio: 'Internet radio', audiobookshelf: 'Audiobookshelf', youtube: 'YouTube', library: 'your library', audius: 'Audius', archive: 'Internet Archive', musicbrainz: 'MusicBrainz', pubky: 'Pubky', applemusic: 'Apple Music' };
  // "Connect TIDAL" for music none of your services has: with one service named it opens that
  // service's tab in Sources, with more ("TIDAL or Spotify") the Sources page
  const connectArg = (list) => (list && list.length === 1 ? { source: list[0] } : undefined);
  const connectLink = (list) => { const arg = connectArg(list); return `<a data-view="sources" href="${esc(pathFor('sources', arg))}"${arg ? ` data-source="${esc(arg.source)}"` : ''}>Connect ${esc(list.map((c) => SERVICE_NAMES[c] || c).join(' or '))}</a>`; };
  const openConnect = (a) => setView('sources', a.dataset.source ? { source: a.dataset.source } : undefined);
  // ---- where playlist items play from (STEWARD-UX-BRIEF §3) ----
  // A row's source chip: where it plays from, a pin mark when the owner chose it.
  const sourceChip = (t, k) => {
    if (t.pending) return '<span class="chip srcchip wait" aria-label="Finding where this plays"><span class="spin"></span></span>';
    if (phoneMode()) {
      return t.unavailable
        ? `<span class="chip srcchip none" title="${esc(t.unavailable)}">${icon('close')}<span>Unavailable</span></span>`
        : t.plays ? `<span class="chip srcchip${t.pinned ? ' pinned' : ''}" title="${esc(t.plays.label)}">${svcBadge(t.plays.service)}<span>${esc(srcName(t.plays.service))}</span></span>` : '';
    }
    return t.unavailable
      ? `<button class="chip srcchip none" data-psrc="${k}" title="${esc(t.unavailable)}">${icon('close')}<span>Unavailable</span></button>`
      : t.plays ? `<button class="chip srcchip${t.pinned ? ' pinned' : ''}" data-psrc="${k}" title="${esc(t.plays.label)}${t.pinned ? ' · pinned' : t.pinLost ? ' · pinned source not available here' : ''}">${svcBadge(t.plays.service)}<span>${esc(srcName(t.plays.service))}</span>${t.pinned ? icon('pin') : ''}</button>` : '';
  };
  const clearPlPf = () => { if (state.plPfPollTimer) { clearTimeout(state.plPfPollTimer); state.plPfPollTimer = null; } state.plPfPoll = null; state.plPf = null; state.plPfAns = state.plPfSeq || 0; };
  const loadOrder = async () => { const box = $('#gorder'); if (!box) return; try { const o = await api('GET', '/play-order'); box.innerHTML = orderList(o); bindOrderList(box, o.order, async (order) => { try { await api('PUT', '/play-order', { order }); clearPlPf(); homeCache.clear(); loadOrder(); } catch (e) { toast(e.message, 'error'); } }); } catch (e) { box.innerHTML = `<p class="muted small">${esc(e.message)}</p>`; } };
  // The "Play from" order: a short list to drag (or Alt+↑/↓, or the arrow buttons).
  const orderList = (o) => `<ol class="porder" aria-label="Play from, in order">${o.order.map((id, k) => { const sv = o.services.find((x) => x.id === id) || { id, name: id }; return `<li class="porder-row${sv.connected === false ? ' off' : ''}" data-oi="${k}"><span class="porder-grip" data-ogrip="${k}" role="button" tabindex="0" aria-label="Move ${esc(sv.name || id)} (Alt+arrow keys)" title="Drag, or Alt+↑/↓">${icon('menu')}</span><span class="num muted small">${k + 1}</span>${svcBadge(id)}<span class="grow"><span class="porder-name">${esc(sv.name)}</span>${sv.note ? ` <span class="porder-note muted small"><span class="porder-dot">· </span>${esc(sv.note)}</span>` : ''}</span><button class="icon-btn" data-oup="${k}" title="Earlier" aria-label="Move ${esc(sv.name || id)} earlier" ${k === 0 ? 'disabled' : ''}>${icon('chevron', 'ic up')}</button><button class="icon-btn" data-odown="${k}" title="Later" aria-label="Move ${esc(sv.name || id)} later" ${k === o.order.length - 1 ? 'disabled' : ''}>${icon('chevron')}</button></li>`; }).join('')}</ol>`;
  const bindOrderList = (root, order, save) => {
    const move = (i, j) => { if (j < 0 || j >= order.length || i === j) return; const o = [...order]; const [x] = o.splice(i, 1); o.splice(j, 0, x); save(o); };
    $$('[data-oup]', root).forEach((b) => b.onclick = () => move(Number(b.dataset.oup), Number(b.dataset.oup) - 1));
    $$('[data-odown]', root).forEach((b) => b.onclick = () => move(Number(b.dataset.odown), Number(b.dataset.odown) + 1));
    $$('[data-ogrip]', root).forEach((g) => {
      const from = Number(g.dataset.ogrip);
      g.onkeydown = (e) => { if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); move(from, from + (e.key === 'ArrowUp' ? -1 : 1)); } };
      g.onpointerdown = (e) => {
        if (e.button !== 0) return; e.preventDefault(); try { g.setPointerCapture(e.pointerId); } catch {}
        const rows = $$('.porder-row', root); const row = rows[from]; let to = from; const startY = e.clientY;
        row.classList.add('dragging');
        if (e.pointerType !== 'mouse') haptic('drag_start');
        g.onpointermove = (ev) => {
          row.style.transform = `translateY(${ev.clientY - startY}px)`;
          to = from; rows.forEach((r, k) => { if (k === from) return; const b = r.getBoundingClientRect(); const mid = b.top + b.height / 2; if (k < from && ev.clientY < mid) to = Math.min(to, k); if (k > from && ev.clientY > mid) to = Math.max(to, k); });
          rows.forEach((r, k) => { if (k === from) return; const h = row.offsetHeight; r.style.transform = to > from && k > from && k <= to ? `translateY(${-h}px)` : to < from && k >= to && k < from ? `translateY(${h}px)` : ''; });
        };
        const end = (commit) => { g.onpointermove = null; g.onpointerup = null; g.onpointercancel = null; rows.forEach((r) => { r.style.transform = ''; }); row.classList.remove('dragging'); if (commit) move(from, to); };
        g.onpointerup = () => end(true); g.onpointercancel = () => end(false);
      };
    });
  };
  // The "Plays from" chip: the resolver's answer for an item (rows, tiles, the item page).
  const playsChip = (it, long = false) => {
    const pf = it.plays_from;
    if (pf) return `<span class="plays" title="${esc(pf.label)}">${svcIcon(pf.service)}<span>${esc(long ? pf.label : (pf.service === 'library' ? 'Library' : SERVICE_NAMES[pf.service] || pf.service))}</span></span>`;
    if (it.connect && it.connect.length) return `<span class="plays none" title="Not on your services">${icon('zone')}<span>${long ? 'Not on your services · ' : ''}${connectLink(it.connect)}</span></span>`;
    return '';
  };
  // Play through the node's connected services: the library, else the best service link
  // (`GET /v1/discover/play`); nothing connected offers Sources and a preview.
