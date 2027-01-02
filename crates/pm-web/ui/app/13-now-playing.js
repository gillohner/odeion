  // ---- Now Playing overlay -------------------------------------------------
  const overlay = $('#nowplaying');
  // Back closes it like a menu; opening a page from it takes its history entry (setView)
  const npTr = { open: () => !overlay.hidden, close: (fromBack) => toggleNowPlaying(false, fromBack) };
  let npReturn = null; // (what had the focus when it opened: it gets it back on close)
  let npOpenGen = 0; // bumped on each open/close so an in-flight Add to collection… doesn't land after closing Now playing
  const toggleNowPlaying = (force, fromBack) => {
    const open = force === true ? true : force === false ? false : overlay.hidden;
    const was = !overlay.hidden;
    if (open !== was) npOpenGen += 1;
    if (open && !was) { const a = document.activeElement; npReturn = a && a !== document.body && !overlay.contains(a) ? a : null; }
    overlay.hidden = !open;
    document.body.classList.toggle('np-open', open);
    if (open && !was) npPanes().forEach((el) => { el.scrollTop = 0; }); // (opened anew: from its top)
    // (what it covers is out of reach for Tab and screen readers while it is open: the side bar, the
    // page and the phone's tabs; a desktop's player bar is not under it and stays)
    $$('.shell > .sidebar, .shell > .content, .shell > .bottomnav').forEach((el) => { el.inert = open; });
    if (open) { if (!was) { transients.push(npTr); pushTransient(); } renderNowPlaying(); }
    // (a toast on screen moves with the bars: Now playing hides the mini player and the tabs)
    // (and the connection bar: above them, or at the top while they are hidden; after
    // renderNowPlaying so #npclose exists on the first open)
    placeConnbar();
    { const t = toastBox; if (t.classList.contains('show')) placeToast(t); }
    if (open) return;
    endNpPress(false);
    clearNpTouch();
    if (resetNpSwipe) resetNpSwipe();
    npSwipeId = null;
    flushNpPress();
    lyricsErr = null;
    state.npNeedsRedraw = false;
    const k = transients.indexOf(npTr); if (k >= 0) transients.splice(k, 1);
    const ks = transients.indexOf(npSheetTr); if (ks >= 0) transients.splice(ks, 1);
    if (npCompact()) state.npSheet = null;
    state.npTabMark = null; // (the next open draws the tab line in place, not from where it was)
    // Focus goes back to what had it when it opened (the ⋯ or row N was pressed on, the mini player
    // clicked), if it is still there; else to the mini player, not to the page's top
    if (was && (!document.activeElement || document.activeElement === document.body || overlay.contains(document.activeElement))) {
      // (not a text field: on a phone its keyboard would come up)
      const r = npReturn; const b = r && r.isConnected && !r.closest('[inert]') && r.getClientRects().length && !r.matches('input, textarea, [contenteditable]') ? r : $('#np');
      if (b) b.focus({ preventScroll: true });
    }
    if (was) npReturn = null;
    if (was) { clearNpTagWait(); state.npWant = null; }
    if (was && fromBack !== true) popTransient();
  };
  // Swipes on a phone (owner, 2026-11-08: "use swipe gestures … down swipe, up on song, and next song
  // and previous"), with Pointer Events: a finger (or pen) only, never a mouse. The first 10 px decide
  // the direction; sideways, `move` follows the finger and past 40 px (or a quick flick) `left` or
  // `right` runs as it slides out, else it snaps back; up and down run `up` / `down` past 40 / 60 px.
  // A drag that starts on a slider (unless `o.seek` handles it for vertical swipes) or a field is the slider's. The tap a swipe leaves is dropped.
  const calmMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  // (how a scripted scroll moves: at once for people who asked for less motion)
  const glide = () => (calmMotion() ? 'auto' : 'smooth');
  const swipeable = (el, o) => {
    let s = null;
    let menuClosed = false;
    const setActive = (v) => { if (o.onActive) o.onActive(v); };
    const seekVal = (rect, x) => String(Math.round(Math.max(0, Math.min(1, (x - rect.left) / (rect.width || 1))) * 1000));
    const reset = () => {
      const hadSeek = !!(s && s.seek);
      if (hadSeek) {
        delete s.seek.dataset.dragging;
        if (s.seek.isConnected && s.seek.value !== s.seekStart) {
          s.seek.value = s.seekStart;
          s.seek.dispatchEvent(new Event('input', { bubbles: true }));
          delete s.seek.dataset.dragging;
        }
      }
      if (s && s.move) { s.move.classList.remove('dragging'); s.move.style.transform = ''; s.move.style.opacity = ''; }
      s = null;
      setActive(null);
      if (hadSeek && el === overlay && !overlay.hidden && state.npNeedsRedraw) npStale();
    };
    // (a second finger is not primary and is ignored; a new primary press replaces a gesture whose end
    // never came here)
  const isIOSUa = () => /iPhone|iPad|iPod/.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const seekFromTouch = (e) => {
      if (!o.seek) return null;
      return o.seek(e) || [...(e.changedTouches || [])].map((t) => t.target && t.target.closest && o.seek({ target: t.target })).find(Boolean) || null;
    };
    el.addEventListener('touchstart', (e) => {
      // Chromium/Android WebView can dispatch pointerdown before touchstart, so adopt the primary
      // finger's touch identifier once the overlay capture listener has recorded it in npTouches.
      if (el === overlay && s && s.touchId == null && e.touches.length === 1) {
        const t = e.changedTouches && e.changedTouches[0];
        s.touchId = (t && npTouches.has(t.identifier) && Math.hypot(t.clientX - s.x, t.clientY - s.y) < 25)
          ? t.identifier
          : matchNpTouch({ pointerType: 'touch', clientX: s.x, clientY: s.y });
      }
      if (!o.seek || (o.when && !o.when(e))) return;
      const hit = seekFromTouch(e);
      if (e.touches.length !== 1) {
        if (hit) e.preventDefault();
        if (s && s.seek) reset();
        return;
      }
      if (hit) {
        e.preventDefault();
        if (!menuEl.hidden) { menuClosed = true; closeMenu(); }
      }
    }, { passive: false });
    el.addEventListener('touchend', (e) => { if (e.touches.length === 0) setTimeout(() => { menuClosed = false; }, 0); }, { passive: true });
    el.addEventListener('touchcancel', (e) => { if (e.touches.length === 0) setTimeout(() => { menuClosed = false; }, 0); }, { passive: true });
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' || !e.isPrimary) return;
      reset();
      const seek = o.seek ? o.seek(e) : null;
      if (seek && (menuClosed || !menuEl.hidden)) {
        menuClosed = false;
        if (!menuEl.hidden) closeMenu();
        return;
      }
      menuClosed = false;
      if ((o.when && !o.when(e)) || (!seek && e.target.closest('input, textarea, select, [data-noswipe]'))) return;
      const edgeIOS = isIOSUa() && (e.clientX < 24 || e.clientX > window.innerWidth - 24);
      const scroll = seek && o.scroll ? o.scroll(e) : null;
      const touchId = el === overlay ? matchNpTouch(e) : null;
      s = { x: e.clientX, y: e.clientY, lastY: e.clientY, t: e.timeStamp, id: e.pointerId, touchId, dir: null, from: o.origin ? o.origin(e) : null, move: o.move ? o.move(e) : null, xok: !seek && !edgeIOS && (o.x ? o.x(e) : true), seek, scroll, seekRect: seek ? seek.getBoundingClientRect() : null, seekStart: seek ? seek.value : null };
      setActive(s.id);
      // (held from the press on: a redraw would take the slider from under the finger, so renderNowPlaying waits. A pen
      // that sends no touch events would move the slider by its mouse events too. Its release comes here also when Now
      // playing was closed meanwhile)
      if (seek) { seek.dataset.dragging = '1'; e.preventDefault(); try { el.setPointerCapture(e.pointerId); } catch { /* not a live pointer (a test's) */ } }
    });
    el.addEventListener('pointermove', (e) => {
      if (!s || e.pointerId !== s.id) return;
      const dx = e.clientX - s.x; const dy = e.clientY - s.y;
      if (!s.dir && Math.hypot(dx, dy) > 10) {
        s.dir = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y';
        if (s.dir === 'y' && s.seek) delete s.seek.dataset.dragging;
        if (s.dir === 'y' && s.scroll && s.scroll.isConnected) { s.scroll.scrollTop -= dy; s.lastY = e.clientY; }
        // The rest of the gesture comes here even when a redraw replaces what the finger pressed
        // (the mini player redraws several times a second while it plays); not on the press, or a
        // tap on a button in it would land here instead
        try { el.setPointerCapture(e.pointerId); } catch { /* not a live pointer (a test's) */ }
      } else if (s.dir === 'y' && s.scroll && s.scroll.isConnected) {
        s.scroll.scrollTop -= (e.clientY - s.lastY);
        s.lastY = e.clientY;
      }
      if (s.dir === 'x' && s.seek) {
        if (s.seek.isConnected) { s.seek.value = seekVal(s.seekRect, e.clientX); s.seek.dispatchEvent(new Event('input', { bubbles: true })); }
      } else if (s.dir === 'x' && s.xok && s.move && (o.left || o.right) && !calmMotion()) { s.move.classList.add('dragging'); s.move.classList.remove('snap'); s.move.style.transform = `translateX(${dx}px)`; s.move.style.opacity = String(Math.max(0.35, 1 - Math.abs(dx) / 320)); }
    });
    el.addEventListener('pointerup', (e) => {
      if (!s || e.pointerId !== s.id) return;
      const dx = e.clientX - s.x; const dy = e.clientY - s.y; const v = Math.abs(dx) / Math.max(1, e.timeStamp - s.t);
      const g = s; s = null; setActive(null);
      if (g.seek && g.dir !== 'y') {
        delete g.seek.dataset.dragging;
        if (g.seek.isConnected && !el.hidden) { // (Now playing closed under the finger: no seek)
          g.seek.value = seekVal(g.seekRect, e.clientX);
          g.seek.dispatchEvent(new Event('input', { bubbles: true }));
          delete g.seek.dataset.dragging;
          g.seek.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (el === overlay && !overlay.hidden && state.npNeedsRedraw) npStale();
        return;
      }
      let run = null;
      if (g.dir === 'x' && g.xok && (Math.abs(dx) > 40 || (v > 0.5 && Math.abs(dx) > 20))) run = dx < 0 ? o.left : o.right;
      else if (g.dir === 'y' && !g.scroll) run = dy < -40 ? o.up : dy > 60 ? o.down : null;
      if (g.dir) el.dataset.swiped = String(Date.now());
      const m = g.move;
      if (m && g.dir === 'x' && g.xok && !calmMotion()) {
        m.classList.remove('dragging'); m.classList.add('snap');
        if (run) {
          // out the side it went, back in from the other (the new song draws meanwhile)
          const w = m.offsetWidth || 300; m.style.transform = `translateX(${dx < 0 ? -w : w}px)`; m.style.opacity = '0';
          setTimeout(() => { m.classList.remove('snap'); m.style.transform = `translateX(${dx < 0 ? w * 0.4 : -w * 0.4}px)`; void m.offsetWidth; m.classList.add('snap'); m.style.transform = ''; m.style.opacity = ''; setTimeout(() => m.classList.remove('snap'), 260); }, 200);
        } else { m.style.transform = ''; m.style.opacity = ''; setTimeout(() => m.classList.remove('snap'), 260); }
      } else if (m) { m.classList.remove('dragging'); m.style.transform = ''; m.style.opacity = ''; }
      if (g.dir && el === overlay) { endNpPress(false); const tid = g.touchId != null ? g.touchId : matchNpTouch(e); if (tid != null) dropNpTouch(tid); } // (its touchend is still to come: the swipe's own draw doesn't wait for it; keep any other resting finger)
      if (run) run(g.from);
      if (g.dir && el === overlay) {
        flushNpPress();
        if (!overlay.hidden && state.npNeedsRedraw) npStale();
      }
    });
    el.addEventListener('pointercancel', (e) => { if (s && e.pointerId === s.id) reset(); });
    // (its own capture only: taking it makes the pressed child lose its implicit one, which bubbles here)
    el.addEventListener('lostpointercapture', (e) => { if (e.target === el && s && e.pointerId === s.id) reset(); });
    // (the click a swipe ends with is not a tap)
    // (only a real one: the swipe's own action may press a button in it)
    el.addEventListener('click', (e) => { if (e.isTrusted && Date.now() - Number(el.dataset.swiped || 0) < 400) { e.preventDefault(); e.stopPropagation(); } }, true);
    return reset;
  };
  // Mini player: tap or swipe up opens Now playing, left is the next song, right the previous;
  // down does nothing (no stop by accident)
  swipeable($('.player'), {
    when: () => shellMode() === 'phone' && overlay.hidden,
    move: () => $('#np'),
    left: () => $('#next').click(), right: () => $('#prev').click(),
    up: () => toggleNowPlaying(true),
  });
  // Now playing on one screen (docs/ux/responsive.md, build step 2): the player, and its sheets.
  // Tablets and desktops keep one of five (Queue, Lyrics, Details, Sources, Tags) open beside it.
  // Phones (and windows up to 720 px) show the player alone, on one screen that doesn't scroll, with
  // three buttons under it: Up next, Lyrics and More (Details, Sources, Tags); each opens one
  // full-height sheet with a tab bar, its own scroll, closed by a swipe down or back (owner,
  // 2026-11-08: the one long scroll of 11-05 "feels weird"). The open sheet survives re-renders (state.npSheet).
  const NP_PART = { details: 'Details', sources: 'Sources', tags: 'Tags' };
  const NP_COMPACT = [['queue', 'Up next', 'queue'], ['lyrics', 'Lyrics', 'notes'], ['more', 'More', 'info']];
  const NP_SHEETS_ALL = [['queue', 'Queue', 'queue'], ['lyrics', 'Lyrics', 'notes'], ['details', 'Details', 'info'], ['sources', 'Sources', 'archive'], ['tags', 'Tags', 'compass']];
  const npCompactTabs = () => NP_COMPACT.filter(([k]) => k !== 'lyrics' || offers('lyrics'));
  const npSheets = () => NP_SHEETS_ALL.filter(([k]) => (k !== 'tags' || canTag() || offers('suggested-tags') || offers('discover') || offers('home')) && (k !== 'lyrics' || offers('lyrics')));
  // Compact: the phone arrangement (sheets over the player), also in a desktop window narrower than two columns need
  const npCompact = () => shellMode() === 'phone' || window.innerWidth <= 720;
  // The line under the open tab (two columns): its left, its width and the foot of the tab's own
  // row. Under 1100 px the tabs may wrap onto two rows, and a line at the foot of the whole row sat
  // under a tab of the second (with Queue open, Tags looked open)
  const npTabMark = (on) => ({ x: `${on.offsetLeft}px`, y: `${on.offsetTop + on.offsetHeight}px`, w: String(on.offsetWidth / 100) });
  const setNpTabMark = (tabs, m) => { for (const k of ['x', 'y', 'w']) tabs.style.setProperty(`--tab-${k}`, m[k]); };
  // (measured where the open tab is now, and kept as the place the next draw slides from)
  // (the first place is drawn as it is, with no slide in from the row's corner: data-glide, which
  // turns the slide on, comes once that place is drawn)
  const markNpTab = (tabs, on) => {
    if (!on.isConnected || !on.offsetWidth) return;
    setNpTabMark(tabs, state.npTabMark = npTabMark(on));
    if (tabs.dataset.glide == null) { void getComputedStyle(tabs, '::after').transform; tabs.dataset.glide = ''; }
  };
  // A window resize or a change of text size moves the tabs without a redraw: the line follows the
  // open tab whenever the tab row or a tab changes size
  const npTabSized = window.ResizeObserver ? new ResizeObserver(() => {
    const tabs = !overlay.hidden && !npCompact() && $('.np-sheet-tabs', overlay); const on = tabs && $('.chip.on', tabs);
    if (on) markNpTab(tabs, on);
  }) : null;
  // On a phone with enlarged text, Now playing's body may exceed its box above the dock: turn on
  // vertical touch scrolling only then so 100 % layouts keep zero overflow clipping and cover swipes.
  const npPanes = () => $$('.np2.compact, .np2.compact .np-body', overlay); // (what scrolls: the whole of it on a short screen, its body with large text)
  const npScroller = () => {
    const pg = !overlay.hidden && npCompact() && $('.np2.compact:not(.np-idle)', overlay);
    if (!pg) return null;
    if (/^(auto|scroll)$/.test(getComputedStyle(pg).overflowY) && pg.scrollHeight > pg.clientHeight + 1) return pg;
    const body = $('.np-body', pg);
    if (body && /^(auto|scroll)$/.test(getComputedStyle(body).overflowY) && body.scrollHeight > body.clientHeight + 1) return body;
    return null;
  };
  const syncNpBodyScroll = () => {
    const pg = !overlay.hidden && npCompact() && $('.np2.compact:not(.np-idle)', overlay);
    const body = pg && $('.np-body', pg);
    const player = body && $('.np-player', body);
    if (pg && body && player) pg.classList.toggle('np-scroll', player.offsetHeight > body.clientHeight + 1); // (its box, never lower than its content: scrollHeight counts the buttons' reach too, and turned this on and off for good)
  };
  const npBodySized = window.ResizeObserver ? new ResizeObserver(syncNpBodyScroll) : null;
  // (on a phone Details, Sources and Tags are parts of More: asking for one opens More at it; More
  // asked for on a wider screen is its Details)
  const npSheetNow = () => {
    let k = state.npSheet;
    if (npCompact()) { if (NP_PART[k]) { state.npMoreAt = k; k = state.npSheet = 'more'; } return npCompactTabs().some(([x]) => x === k) ? k : null; }
    if (k === 'more') k = state.npMoreAt || 'details';
    return npSheets().some(([x]) => x === k) ? k : 'queue';
  };
  const npTabs = () => (npCompact() ? npCompactTabs() : npSheets());
  // The speaker before Now playing's volume slider is Mute, as in the bar's volume popover and on a Zones
  // card: under 900 px the bar, with that popover, goes while Now playing shows a song, so muting meant
  // closing Now playing first. A phone has no player bar at all, so this and its Zones cards' are its
  // Mute: before, muting a speaker from a phone meant dragging its volume to 0 and back
  const npMuteHtml = (z) => {
    const r = zoneVolume(z);
    const m = !!(r ? r.muted : z && z.id === BROWSER && audio.muted);
    return `<button class="icon-btn" id="npmute" data-volmute="${esc(z.id)}" aria-pressed="${m}" title="${m ? 'Unmute' : 'Mute'}" aria-label="Mute">${icon('volume')}</button>`;
  };
  // What a re-render keeps: how far the player and its sheet are scrolled, and the focused control
  const npKeep = () => {
    const a = document.activeElement; const body = $('.np-sheet-body', overlay);
    let focus = null; let sel = null;
    if (a && overlay.contains(a)) {
      const where = a.closest('.np-dock') ? '.np-dock ' : a.closest('.np-sheet-tabs') ? '.np-sheet-tabs ' : a.closest('.np-tabs') ? '.np-tabs ' : a.closest('.np-strip') ? '.np-strip ' : a.closest('.np-transport') ? '.np-transport ' : '';
      if (a.id) { focus = '#' + CSS.escape(a.id); if (a.id === 'nptagadd') sel = [a.selectionStart, a.selectionEnd, a.selectionDirection || 'none']; }
      else if (a.hasAttribute('data-hsconnect')) focus = '[data-hsconnect]';
      else if (a.hasAttribute('data-npsugg-more')) focus = `${where}[data-npsugg-more]`;
      else for (const [attr, prop] of [['npsheet', 'npsheet'], ['npqi', 'npqi'], ['npt', 'npt'], ['nptagrm', 'nptagrm'], ['np-tag', 'npTag'], ['np-adding', 'npAdding'], ['tsugg', 'tsugg'], ['npswitch', 'npswitch'], ['lnudge', 'lnudge']]) {
        if (a.dataset && a.dataset[prop] != null) { focus = `${where}[data-${attr}="${CSS.escape(a.dataset[prop])}"]`; break; }
      }
    }
    const lines = $('.lyric-lines', overlay);
    const w = state.npWant && state.npWant.gen === npGen && Date.now() - state.npWant.at <= 3000 ? state.npWant : null;
    const scroll = body ? (w && w.scroll != null ? w.scroll : body.scrollTop) : 0;
    const lyric = lines ? (w && w.lyric != null ? w.lyric : lines.scrollTop) : 0;
    return { sheet: overlay.dataset.sheet || '', panes: npPanes().map((el) => el.scrollTop), scroll, lyric, focus, sel, inside: !!a && overlay.contains(a) };
  };
  // The sheet over a phone's player is a layer of its own for back: back closes it first, then Now playing
  const npSheetTr = { layer: true, open: () => !overlay.hidden && npCompact() && !!state.npSheet && !!$('.np-bsheet:not([hidden])', overlay), close: () => closeNpSheet(true) };
  const closeNpSheet = (fromBack) => {
    const k = transients.indexOf(npSheetTr); if (k >= 0) { transients.splice(k, 1); if (fromBack !== true) popTransient(true); }
    if (!state.npSheet) return;
    const was = state.npSheet; const sh = $('.np-bsheet', overlay);
    const done = () => { state.npSheetClosing = null; if (state.npSheet !== was) return; state.npSheet = null; renderNowPlaying(true); const b = $(`.np-dock [data-npsheet="${was}"]`, overlay); if (b && fromBack !== 'quiet') b.focus({ preventScroll: true }); };
    if (sh && !calmMotion()) { sh.classList.add('closing'); state.npSheetClosing = was; setTimeout(done, 190); } else done();
  };
  // Under 900 px a desktop window's player bar goes while Now playing shows a song (its transport is
  // the one there; app.css), as a phone's mini player does. A focus left on the bar (Now playing opened
  // from it by keyboard, the window made narrower) moves to the same control here, else to Close; on a
  // phone the same goes for the hidden mini player. The bar's control last focused is kept (until a
  // focus leaves it while the bar shows), since the browser may drop a focus on a control it hides
  // before the width change is told
  const NP_BAR_TWIN = { toggle: '.np-transport [data-npt="toggle"]', prev: '.np-transport [data-npt="prev"]', next: '.np-transport [data-npt="next"]', shufflebtn: '.np-transport [data-npt="shuffle"]', repeatbtn: '.np-transport [data-npt="repeat"]', seek: '#npseek', zonebtn: '#npzone', quality: '#npmore', vol: '#npvol', volbtn: '#npvol', barmute: '#npmute' };
  // Now playing's Mute goes to the bar's Mute where the bar shows it (beside its slider, from 1280 px;
  // offline down to 760 px), else to the bar's volume button (whose popover has Mute)
  const NP_TO_BAR = new Map([['npmute', ['barmute', 'volbtn']]]);
  const barAway = () => { const bar = $('.player'); return !bar || !bar.getClientRects().length; };
  let barFocus = null;
  { const bar = $('.player'); if (bar) { bar.addEventListener('focusin', (e) => { barFocus = e.target; }); bar.addEventListener('focusout', (e) => { if (e.relatedTarget || bar.getClientRects().length) barFocus = null; }); } }
  const barFocusOut = () => {
    const bar = $('.player'); if (overlay.hidden || !bar || !barAway()) return;
    const a = document.activeElement;
    const from = a && bar.contains(a) ? a : (!a || a === document.body) && barFocus && bar.contains(barFocus) ? barFocus : null;
    barFocus = null; // (used once: a later draw never pulls the focus on its own)
    if (!from || from.getClientRects().length) return;
    const t = (NP_BAR_TWIN[from.id] && $(NP_BAR_TWIN[from.id], overlay)) || $('#npclose', overlay);
    if (t && t.getClientRects().length) t.focus({ preventScroll: true });
  };
  // The window made narrower with Now playing open: the popovers the bar opened go with it (its volume
  // would be a second one beside Now playing's slider); a focus in one moves to its twin here
  const barGone = () => {
    if (overlay.hidden || !barAway()) return;
    const a = document.activeElement; let to = null;
    for (const [sel, mine, close, twin] of [['#volpop', true, closeVolPop, (f) => (f.closest('[data-volmute]') ? '#npmute' : '#npvol')], ['#jobpop', true, closeJobPop, '#npclose'], ['#qpanel', qOpener === '#quality', closeQPanel, '#npmore'], ['#zonepop', zOpener === '#zonebtn', closePop, '#npzone']]) {
      const p = $(sel); if (!mine || !p || p.hidden) continue;
      if (a && p.contains(a)) to = typeof twin === 'function' ? twin(a) : twin;
      close();
    }
    const t = to && $(to, overlay);
    if (t && t.getClientRects().length) t.focus({ preventScroll: true }); else barFocusOut();
  };
  // The Sound panel opened from Now playing (its Sound button with nothing playing, ⋯ with a song) stays
  // when Now playing is drawn again: its opener is then this view's control that holds Sound, which says it
  // is open and gets the focus back on close. Where none does: the bar's Sound pill when it shows ("Nothing
  // playing" under 900 px on a computer brings the bar back), else Close. The pill holds it for Now playing:
  // a song starting under 900 px gives it back to ⋯ (the bar goes again), and the panel stays. ⋯ holds
  // Sound only where it has a Sound line (npMoreHasSound: a phone, or the bar gone, where the bar's Sound
  // pill is out of reach); where the bar shows, its pill does, also across a 900 px width change (called
  // then too, before the bar's popovers go)
  const npMoreHasSound = () => shellMode() === 'phone' || barAway();
  const npSoundOpener = () => {
    if (qPanel.hidden || !(['#npsound', '#npmore', '#npclose'].includes(qOpener) || (qOpener === '#quality' && qFromNp))) return;
    const pill = $('#quality'); const pillSeen = !barAway() && !!pill && pill.getClientRects().length > 0;
    const was = qOpener;
    qOpener = ['#npsound', ...(npMoreHasSound() ? ['#npmore'] : [])].find((s) => $(s, overlay)) || (pillSeen ? '#quality' : '#npclose');
    qFromNp = qOpener === '#quality';
    if (pill) pill.setAttribute('aria-expanded', String(qFromNp));
    { const o = was !== qOpener && was !== '#quality' && $(was, overlay); if (o && o.hasAttribute('aria-expanded')) o.setAttribute('aria-expanded', 'false'); } // (the one it had, still drawn: a width change)
    if (qOpener !== '#npclose' && !qFromNp) $(qOpener, overlay).setAttribute('aria-expanded', 'true');
  };
  // The window made wider again (900 px and up): the bar is back and Now playing's transport and volume
  // go; a focus on one of them moves to the same control in the bar. Now playing's control last focused
  // is kept, as the bar's is above (a redraw or the browser may drop the focus before the width change is told)
  let npFocus = null;
  overlay.addEventListener('focusin', (e) => { npFocus = e.target; });
  overlay.addEventListener('focusout', (e) => { if (e.relatedTarget || e.target.getClientRects().length) npFocus = null; });
  document.addEventListener('pointerdown', () => { npFocus = null; }, true); // (a press: the keyboard focus is not the one to follow)
  const barBack = () => {
    const a = document.activeElement;
    const from = a && overlay.contains(a) ? a : (!a || a === document.body) ? npFocus : null;
    npFocus = null;
    if (overlay.hidden || barAway() || !from || from.getClientRects().length) return;
    const t = (NP_TO_BAR.get(from.id) || Object.keys(NP_BAR_TWIN).filter((id) => from.matches(NP_BAR_TWIN[id]))).map((id) => $('#' + id)).find((e) => e && e.getClientRects().length);
    if (t) t.focus({ preventScroll: true });
  };
  if (window.matchMedia) { const narrow = matchMedia('(max-width: 899px)'); if (narrow.addEventListener) narrow.addEventListener('change', (e) => { if (!overlay.hidden) npSoundOpener(); if (e.matches) barGone(); else barBack(); if (!overlay.hidden) npMoreSync(); }); }
  // The song Now playing shows, and the zone it plays on: its seek bar and lyric lines act on that song
  // only while the zone still plays it. While a queue replace's new song opens, the old one stays drawn
  // (see holdNpIdle), and a seek sent then would start the new song at the old one's place
  let npDrawn = null;
  const npOnSong = () => { const c = currentZone(); const p = c && c.now_playing; return !!npDrawn && !!p && c.id === npDrawn.zone && p.item.id === npDrawn.id && (p.item.uri || '') === npDrawn.uri; };
  // (Now playing drawn for a song or zone that is not the one playing now: drawn again, unless its song is held)
  const npStale = () => { if (!npHeld()) renderNowPlaying(); };
  // Now playing's ⋯ menu, and the name its button gets from it (`say`): Sound and Leave are in it only
  // where the bar is out of reach (a phone's bar has no sound pill; a narrow window's bar is gone under
  // a song), so the name follows the bar, the listen-along and the song page. `b`: the button it opens from
  let npMorePage = null;
  let npMoreItem = null;
  const npSongUri = (it, songPage) => {
    const u = songPage ? uriOf('song', songPage) : null;
    return u || (it && it.uri && /^(https?:\/\/|pubky:\/\/)/.test(it.uri) ? it.uri : null);
  };
  const npAddCollection = async (it, songPage) => {
    const tid = trackIdOf(it);
    if (tid != null) return pickTrackCollection(tid, it.title);
    const uri = npSongUri(it, songPage);
    if (!uri) return toast('This song has no link to add yet');
    const og = npOpenGen;
    return uriMenu($('#npmore') || $('#np'), [uri], it.title, () => !overlay.hidden && npOpenGen === og);
  };
  const npMoreItems = (b, songPage, it = npMoreItem) => [
    ...(offers('collections') && it && (trackIdOf(it) != null || !!npSongUri(it, songPage)) ? [{ say: 'add to collection', label: 'Add to collection…', icon: 'playlist', run: () => npAddCollection(it, songPage) }] : []),
    ...(aiReady() && canTag() && it && (trackIdOf(it) != null || !!npSongUri(it, songPage)) ? [{ say: 'tag these', label: 'Tag these', icon: 'ai', own: true, run: () => {
      const refreshNpTags = () => {
        const cur = currentNowPlayingItem();
        if (!overlay.hidden && $('#nppubky', overlay) && cur && trackIdOf(cur) === trackIdOf(it) && (cur.uri || '') === (it.uri || '')) return fillNpPubky(cur);
      };
      return openTagProposalsDialog([{ ...it, uri: npSongUri(it, songPage) || it.uri, track_id: trackIdOf(it), title: itemName(it) }], { scope: 'now-playing', title: itemName(it), opener: () => (!overlay.hidden ? $('#npmore', overlay) : null), onApplied: refreshNpTags, onUndo: refreshNpTags });
    } }] : []),
    ...(npMoreHasSound() ? [{ say: 'sound', label: 'Sound', note: 'Where it plays from, how it gets to you, DSP', icon: 'volume', run: () => setTimeout(() => openQPanel('#npmore'), 0) }] : []),
    // (listening along with someone: the bar's chip with Leave is out of reach there too)
    ...(state.along && (shellMode() === 'phone' || barAway()) ? [{ say: 'leave listening along', label: `Leave ${personName(state.along)}'s music`, note: 'Stop listening along', icon: 'people', run: leaveAlong }] : []),
    // (a phone's Now playing already fills its screen: Dashboard there only opened a copy of it)
    ...(shellMode() === 'phone' ? [] : [{ say: 'dashboard', label: 'Dashboard', note: 'Full screen, for a TV or tablet', icon: 'external', run: () => window.open(`/now-playing?zone=${encodeURIComponent(state.zone)}`, '_blank', 'noopener') }]),
    { say: 'sleep timer', label: sleepLabel() === 'Sleep' ? 'Sleep timer' : sleepLabel(), icon: 'moon', run: () => setTimeout(() => showMenu(b, [{ title: 'Sleep timer' }, ...[15, 30, 45, 60, 90].map((m) => ({ label: `${m} minutes`, icon: 'moon', run: () => setSleep(m * 60) })), { label: 'Off', icon: 'close', run: () => setSleep(null) }]), 0) },
    ...(isBrowser() ? [] : [{ say: 'DSP', label: 'DSP', note: 'Equaliser, crossfeed, room correction', icon: 'settings', run: () => { state.dspOpen = state.zone; setView('settings', 'playback'); } }]),
    ...(songPage ? [{ say: 'song page', label: 'Go to song page', icon: 'compass', run: () => setView('item', { kind: 'song', id: songPage }) }] : []),
  ];
  const npMoreSync = () => { const b = $('#npmore', overlay); if (b) b.setAttribute('aria-label', `More: ${npMoreItems(b, npMorePage).map((i) => i.say).join(', ')}`); };
  state.onNpMoreSync = () => { if (!overlay.hidden && overlay.dataset.npidle !== '1') npMoreSync(); };
  // The empty Now playing on a phone covers the mini player and its "Along with … · Leave" chip:
  // Leave is here then (a desktop's bar stays beside it with nothing playing). Drawn again when the
  // listen-along starts or ends (renderAlong)
  const npLeaveIdle = () => !!state.along && shellMode() === 'phone';
  const npAlongSync = () => {
    if (overlay.hidden) return;
    if (overlay.dataset.npidle === '1') { if (!!$('#npleave', overlay) !== npLeaveIdle()) renderNowPlaying(); } else npMoreSync();
  };
  let npPress = null;
  let npPressWait = [];
  const npTouches = new Map();
  let npTouchTimer = null;
  let npSwipeId = null;
  let resetNpSwipe = null;
  const clearNpTouch = () => { clearTimeout(npTouchTimer); npTouchTimer = null; npTouches.clear(); };
  const dropNpTouch = (id) => {
    if (id == null) return;
    npTouches.delete(id);
    if (!npTouches.size) { clearTimeout(npTouchTimer); npTouchTimer = null; }
  };
  const matchNpTouch = (e) => {
    if (e.pointerType !== 'touch' || !npTouches.size) return null;
    let best = null; let bestD = 25;
    for (const [id, pt] of npTouches) {
      const d = Math.hypot(pt.x - e.clientX, pt.y - e.clientY);
      if (d < bestD) { bestD = d; best = id; }
    }
    return best;
  };
  const bumpNpTouch = () => {
    clearTimeout(npTouchTimer);
    npTouchTimer = setTimeout(() => { clearNpTouch(); if (!overlay.hidden && state.npNeedsRedraw) npStale(); }, 5000);
  };
  overlay.addEventListener('touchstart', (e) => {
    if (overlay.hidden) return;
    for (const t of e.changedTouches || []) npTouches.set(t.identifier, { x: t.clientX, y: t.clientY });
    if (npTouches.size) bumpNpTouch();
    // (taken out of the page under the finger, what it pressed still gets the touch's end, the document doesn't)
    for (const ev of ['touchend', 'touchcancel']) e.target.addEventListener(ev, onNpTouchDone, { passive: true });
  }, { capture: true, passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!npTouches.size || overlay.hidden) return;
    for (const t of e.changedTouches || []) { if (npTouches.has(t.identifier)) npTouches.set(t.identifier, { x: t.clientX, y: t.clientY }); }
    bumpNpTouch();
  }, { capture: true, passive: true });
  const onNpTouchDone = (e) => {
    if (!npTouches.size) return;
    for (const t of e.changedTouches || []) npTouches.delete(t.identifier);
    if (e.touches && e.touches.length === 0) npTouches.clear();
    if (npTouches.size) return;
    clearNpTouch();
    setTimeout(() => { if (!overlay.hidden && !npTouches.size && state.npNeedsRedraw) npStale(); }, 0);
  };
  document.addEventListener('touchend', onNpTouchDone, { capture: true, passive: true });
  document.addEventListener('touchcancel', onNpTouchDone, { capture: true, passive: true });
  // (a press that ends outside Now playing sends it no pointerup: what waits for it is drawn then too)
  const onNpSwipeDone = (e) => {
    if (npSwipeId == null || e.pointerId !== npSwipeId || e.pointerType === 'mouse') return;
    npSwipeId = null;
    setTimeout(() => { if (!overlay.hidden && state.npNeedsRedraw) npStale(); }, 0);
  };
  document.addEventListener('pointerup', onNpSwipeDone, true);
  document.addEventListener('pointercancel', onNpSwipeDone, true);
  const flushNpPress = () => {
    if (!npPressWait.length) return;
    const fns = npPressWait; npPressWait = [];
    fns.forEach((fn) => fn());
  };
  state.waitNpPress = () => (!npPress || overlay.hidden ? Promise.resolve() : new Promise((res) => npPressWait.push(res)));
  const endNpPress = (flush = false) => {
    if (!npPress) return;
    clearTimeout(npPress.waitTimer);
    clearTimeout(npPress.maxTimer);
    npPress = null;
    if (flush) {
      flushNpPress();
      if (!overlay.hidden && state.npNeedsRedraw) npStale();
    }
  };
  overlay.addEventListener('pointerdown', (e) => {
    if (overlay.hidden || !e.isPrimary || e.button !== 0) return;
    const hit = e.target && e.target.closest && e.target.closest('button, a[href], [role="button"]');
    if (!hit || !overlay.contains(hit)) return;
    endNpPress(false);
    const id = e.pointerId;
    npPress = { id, waitTimer: null, maxTimer: setTimeout(() => endNpPress(true), 3000) };
  }, true);
  overlay.addEventListener('click', () => {
    if (!npPress) return;
    endNpPress(false);
    setTimeout(() => {
      if (!npPress || overlay.hidden) flushNpPress();
      if (!overlay.hidden && state.npNeedsRedraw) npStale();
    }, 0);
  }, true);
  document.addEventListener('pointerup', (e) => {
    if (!npPress || !e.isPrimary || e.pointerId !== npPress.id) return;
    if (npPress.waitTimer == null) npPress.waitTimer = setTimeout(() => endNpPress(true), 400);
  }, true);
  document.addEventListener('pointercancel', (e) => {
    if (!npPress || !e.isPrimary || e.pointerId !== npPress.id) return;
    endNpPress(true);
  }, true);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    clearNpTouch();
    npSwipeId = null;
    if (resetNpSwipe) resetNpSwipe();
    $$('[data-dragging]', overlay).forEach((el) => {
      el.dispatchEvent(new CustomEvent('pm-drag-cancel'));
      delete el.dataset.dragging;
    });
    endNpPress(true);
    if (!overlay.hidden && state.npNeedsRedraw) npStale();
  });
  const renderNowPlaying = (own = false) => {
    if (!overlay.hidden && ($('#npseek[data-dragging], #npvol[data-dragging]', overlay) || (!own && (npPress || npTouches.size || npSwipeId != null)))) { state.npNeedsRedraw = true; return; }
    state.npNeedsRedraw = false;
    const keep = npKeep(); npGen += 1; const gen = npGen;
    const wasIdle = overlay.dataset.npidle === '1'; // (the last draw was "Nothing playing")
    const barWas = !barAway(); // (a song starting under 900 px takes the bar away: what it opened goes too)
    if (npTabSized) npTabSized.disconnect(); // (the tab row it watched is drawn again, or gone)
    const prevUri = overlay.dataset.npuri || ''; const prevTransport = overlay.dataset.transport || '';
    const prevImg = $('#nowplaying .np-big img'); const prevSrc = prevImg && prevImg.complete && prevImg.naturalWidth ? (prevImg.currentSrc || prevImg.src) : null;
    const z = currentZone(); const np = z && z.now_playing;
    if (!np) {
      setTimeout(setArtTint, 0); // no cover: no tint
      const gone = !z && state.zonesSeen && !state.zone && !!state.zoneChoice.gone;
      // (the phone's bar has no zone button or sound pill: both are here, also with nothing playing)
      overlay.innerHTML = `<div class="np-page np2${npCompact() ? ' compact np-idle' : ''}"><div class="np-top"><button class="icon-btn" id="npclose" aria-label="Close Now playing" title="Close">${icon('chevron')}</button><span class="spacer"></span><button class="chip np-zone" id="npzone" aria-haspopup="dialog" aria-controls="zonepop" aria-expanded="${!zonePop.hidden && zOpener === '#npzone'}" aria-label="${gone ? 'No zone selected: choose another zone' : `Playing on ${esc(z ? z.name : 'this zone')}: choose another zone`}">${icon('zone')}<span class="np-zone-name">${esc(z ? z.name : gone ? 'Pick a zone' : 'Zone')}</span></button><span class="spacer"></span>${shellMode() === 'phone' ? `<button class="icon-btn" id="npsound" aria-label="Sound" title="Sound">${icon('volume')}</button>` : ''}<button class="btn ghost" id="npq">${icon('queue')} Queue</button></div><div class="empty">${icon('notes')}<h3>${gone ? `${esc(state.zoneChoice.gone)} ended` : `Nothing playing on ${esc(z ? z.name : 'this zone')}`}</h3><p>${gone ? 'Pick a zone to play.' : 'Pick an album or a song and press play.'}</p>${gone ? '<button class="btn primary" type="button" id="nppickzone">Pick a zone</button>' : shellMode() === 'phone' ? '<button class="btn primary" type="button" id="npfind">Search music</button>' : ''}${npLeaveIdle() ? `<button class="btn ${state.leavingAlong ? 'is-busy is-spinning' : ''}" id="npleave"${state.leavingAlong ? ' disabled aria-busy="true"' : ''}>${icon('people')} Leave ${esc(personName(state.along))}'s music</button>` : ''}</div></div>`;
      $('#npclose').onclick = () => toggleNowPlaying();
      $('#npq').onclick = () => setView('queue');
      $('#npzone').onclick = () => openZonePop('#npzone');
      { const pz = $('#nppickzone'); if (pz) pz.onclick = () => openZonePop('#npzone'); }
      { const sb = $('#npsound'); if (sb) sb.onclick = () => openQPanel('#npsound'); }
      // (it covers a phone's tabs: its way to music is one press, the Search tab's own)
      { const fb = $('#npfind'); if (fb) fb.onclick = searchTab; }
      // (a focus it had, lost while it waited disabled, comes back to Leave if leaving failed (the one shown
      // then: the view may have been drawn again meanwhile), else goes to Close as the view is drawn
      // again without it. leaveAlong marks the button waiting and gives it back, a step after the press:
      // busy() keeps the button's own marks as they were when the press began, and puts them back once
      // it is answered, so it must not find leaveAlong's)
      { const lb = $('#npleave'); if (lb) lb.onclick = async () => { const had = document.activeElement === lb; await null; await leaveAlong(); if (!had || (document.activeElement && document.activeElement !== document.body)) return; const t = $('#npleave', overlay) || $('#npclose', overlay); if (t) t.focus({ preventScroll: true }); }; }
      npSoundOpener();
      { const k = transients.indexOf(npSheetTr); if (k >= 0) { transients.splice(k, 1); popTransient(true); } }
      if (npCompact()) state.npSheet = null;
      npFocus = null; // (the song's controls are gone: a focus on one is not followed later)
      clearNpTagWait(); state.npWant = null;
      overlay.dataset.layout = `${shellMode()}-${npCompact()}`; overlay.dataset.sheet = ''; overlay.dataset.npuri = ''; overlay.dataset.npidle = '1'; npDrawn = null;
      // (drawn again, it keeps the focus it had, as with a song: Playing on after a zone picked by keyboard;
      // playback ending with the focus on a control only the song had (Play, the seek bar, More, its title link) goes to Close, not to the page)
      if (keep.inside && (!document.activeElement || document.activeElement === document.body)) { const f = (keep.focus && $(keep.focus, overlay)) || $('#npclose', overlay); if (f) f.focus({ preventScroll: true }); }
      return;
    }
    const it = np.item;
    // (the fetched queue while it is this zone's; right after another zone is picked it is still the
    // last zone's, and its songs are not this one's: the zone's own, from its last event, until it comes)
    const q = (isBrowser() ? state.browserQueue : (state.queueZone === z.id ? state.queue : (z.queue || []))) || [];
    const idx = z.queue_index != null && q[z.queue_index] && q[z.queue_index].id === it.id ? z.queue_index : q.findIndex((x) => x.id === it.id);
    const rest = idx >= 0 ? q.slice(idx + 1) : [];
    const h = np.signal_path ? headline(zoneNp(z, np).signal_path) : null;
    const colour = Q_COLOUR;
    const fmtLine = np.signal_path ? fmtFormat(np.source_format) + ' → ' + fmtFormat(np.output_format) : '';
    const sheet = npSheetNow();
    // Phones: the player on one screen, the sheets over it (owner, 2026-11-08)
    const one = npCompact();
    const songPage = npPageId(it.uri) || (it.page ? idOf(it.page) : null);
    const links = np.stream_title ? null : npLinksHtml(it, null);
    const sheetBody = (k) => {
      if (k === 'queue') {
        return `<p class="muted small np-sheet-meta">${rest.length ? `Playing next · ${countOf(rest.length, 'songs')}` : 'Nothing after this song'}</p>`
          + (rest.length ? `<div class="list np-queue">${rest.slice(0, 100).map((n, k2) => `<button class="list-row np-qitem" data-npqi="${idx + 1 + k2}" ${n.id != null ? `data-npqid="${esc(String(n.id))}" ` : ''}title="Play this now"><span class="grow"><span class="name">${esc(itemName(n))}</span><span class="sub">${esc(n.artist || '')}</span></span><span class="muted small">${n.duration_ms ? fmt(n.duration_ms) : ''}</span></button>`).join('')}</div>` : '')
          + `<div class="np-sheet-foot"><button class="btn sm ghost" id="npqfull">${icon('queue')} Reorder or clear the queue</button></div>`;
      }
      if (k === 'lyrics') return '<p class="muted" id="nplyricsload">Looking for lyrics…</p><div class="lyrics" id="nplyrics" hidden></div><p class="muted" id="nplyricsnone" hidden>No lyrics found for this song.</p><p class="muted" id="nplyricsinst" hidden>Instrumental</p><div class="lyrics-err" id="nplyricsfail" role="alert" hidden><p class="muted">Lyrics couldn\'t be loaded</p><button class="btn sm again" type="button" id="nplyricsretry">Try again</button></div>';
      if (k === 'details') {
        const albPage = np.stream_title ? null : albumPageIdOf(it);
        return pathHtml(zoneNp(z, np))
            + `<dl class="kv np-facts">${it.album ? `<dt>Album</dt><dd>${albPage ? `<a class="lnk" data-np-detail-album="${esc(albPage)}"${hrefAttr(pathFor('item', { kind: 'album', id: albPage }))}>${esc(it.album)}</a>` : esc(it.album)}</dd>` : ''}${it.artist ? `<dt>Artist</dt><dd>${esc(it.artist)}</dd>` : ''}${np.duration_ms ? `<dt>Length</dt><dd>${fmt(np.duration_ms)}</dd>` : ''}${(() => { const from = npSvc(np); return from && from !== 'stream' && from !== 'download' ? `<dt>Playing from</dt><dd data-npfrom>${esc(from === 'library' ? (phoneMode() ? 'This phone' : 'Your library') : srcName(from))}</dd>` : ''; })()}<dt>Playing on</dt><dd>${esc(z.name)}</dd>${(() => { const o = outputFacts(z); return o ? `<dt>Output</dt><dd class="np-output">${esc(o[0])}${o[1] ? `<span class="muted small np-output-why">${esc(o[1])}</span>` : ''}</dd>` : ''; })()}</dl>`;
      }
      // More (phones): Details, Sources and Tags, one heading each, and the song's page once at the end
      if (k === 'more') return Object.keys(NP_PART).filter((x) => x !== 'tags' || canTag() || offers('suggested-tags') || offers('discover') || offers('home')).map((x) => `<section class="np-part" id="nppart-${x}" aria-labelledby="nppart-h-${x}"><h3 id="nppart-h-${x}">${NP_PART[x]}</h3>${sheetBody(x)}</section>`).join('')
        + (songPage ? `<div class="np-sheet-foot"><button class="btn sm ghost" id="nppage">${icon('compass')} Go to song page</button></div>` : '');
      if (k === 'sources') return `<div id="npsources">${songPage ? '<div class="skeleton" style="height:80px"></div>' : '<p class="muted">This song has no page of its own yet, so its other sources are not known.</p>'}</div>`;
      return '<div class="np-pubky" id="nppubky" aria-live="polite"></div>';
    };
    const tab = ([k, l, ic], cls) => { const on = sheet === k ? ' on' : ''; return `<button class="${cls === 'chip' ? 'chip' : 'np-tab'}${on}" data-npsheet="${k}" ${cls === 'chip' ? `role="tab" id="nptab-${k}" aria-controls="npsheetpanel" aria-selected="${sheet === k}" tabindex="${sheet === k ? 0 : -1}"` : `aria-pressed="${sheet === k}"`}>${cls === 'chip' ? '' : icon(ic)}<span>${l}</span></button>`; };
    const title = np.stream_title ? esc(np.stream_title) : links.title;
    // Phones: three buttons under the player, and the sheet they open (a handle, the song with Play,
    // one tab bar)
    const ctab = ([k, l]) => `<button class="np-stab ${sheet === k ? 'on' : ''}" data-npsheet="${k}" role="tab" id="nptab-${k}" aria-controls="npsheetpanel" aria-selected="${sheet === k}" tabindex="${sheet === k ? 0 : -1}">${l}</button>`;
    const dockHtml = () => `<nav class="np-dock" aria-label="More about this song"${under}>${npCompactTabs().map(([k, l, ic]) => `<button class="np-dockbtn" data-npsheet="${k}" aria-expanded="${sheet === k}" aria-controls="npbsheet">${icon(ic)}<span>${l}</span></button>`).join('')}</nav>`;
    const bsheetHtml = () => `<section class="np-bsheet${sheet && !keep.sheet ? ' opening' : ''}${sheet && state.npSheetClosing === sheet ? ' closing' : ''}" id="npbsheet" role="dialog" aria-modal="true" aria-label="${sheet ? esc(npCompactTabs().find(([k]) => k === sheet)[1]) : ''}" data-tab="${sheet || ''}" ${sheet ? '' : 'hidden'}>
            <div class="np-sheet-head"><button class="np-grab" id="npgrab" aria-label="Close the sheet" title="Close (swipe down)"><span aria-hidden="true"></span></button>
              <div class="np-strip"><div class="np-strip-art">${itemArt(it, '', npSvc(np))}</div><div class="np-strip-text"><div class="name">${np.stream_title ? esc(np.stream_title) : esc(itemName(it))}</div><div class="sub">${esc(it.artist || '')}</div></div><button class="icon-btn play" data-npt="toggle" data-repeat aria-label="${z.transport === 'playing' ? 'Pause' : 'Play'}">${icon(z.transport === 'playing' ? 'pause' : 'play')}</button></div>
              <div class="np-sheet-tabs np-stabs" role="tablist" aria-label="More about this song">${npCompactTabs().map(ctab).join('')}</div></div>
            <div class="np-sheet-body" role="tabpanel" id="npsheetpanel" ${sheet ? `aria-labelledby="nptab-${sheet}"` : ''} tabindex="-1">${sheet ? sheetBody(sheet) : ''}</div>
          </section>`;
    const artist = np.stream_title ? esc(it.artist || '') : links.artistsHtml;
    const under = one && sheet ? ' inert' : ''; // (what the phone's sheet covers)
    const podEp = isPodcastEp(it) || npSvc(np) === 'podcasts';
    const canSpeed = podEp && isBrowser() && !state.natOn && !state.ytOn && !np.stream_title;
    const podRate = canSpeed ? podcastSpeed() : 1;
    const podRateText = `${podRate}×`;
    overlay.innerHTML = `
      <div class="np-page np2${sheet && !one ? ' has-sheet' : ''}${one ? ' compact' : ''}">
        <div class="np-top"${under}><button class="icon-btn" id="npclose" aria-label="Close Now playing" title="Close (swipe down)">${icon('chevron')}</button><span class="spacer"></span><button class="chip np-zone" id="npzone" aria-haspopup="dialog" aria-controls="zonepop" aria-expanded="${!zonePop.hidden && zOpener === '#npzone'}" aria-label="Playing on ${esc(z.name)}: choose another zone">${icon('zone')}<span class="np-zone-name">${esc(z.name)}</span></button><span class="spacer"></span><button aria-haspopup="menu" aria-expanded="false" class="icon-btn" id="npmore" aria-label="More" title="More">${icon('more')}</button></div>
        <div class="np-body"${under}>
          <section class="np-player" aria-label="Now playing">
            <div class="np-big">${itemArt(it, '', npSvc(np))}</div>
            <div class="np-titlerow"><div class="np-titles">${np.stream_title ? `<div class="eyebrow">Live${it.title ? ` · ${esc(it.title)}` : ''}</div>` : ''}<h1>${title}</h1><div class="artist${links && links.hasAlbum ? ' has-album' : ''}">${artist}</div></div><span id="npheart"></span></div>
            <button class="quality np-quality" id="npquality" title="How the sound gets to you"><span class="qdot" style="background:${h ? colour[h] : 'var(--muted)'}"></span><span>${streamLabel(np) ? esc(streamLabel(np)) : `${h ? LABEL[h] : hereName()}${fmtLine ? ` · ${esc(fmtFormat(np.source_format))}` : ''}`}</span></button>
            <div class="np-progress"><input type="range" id="npseek" min="0" max="1000" value="${np.duration_ms ? Math.round((np.position_ms / np.duration_ms) * 1000) : 0}" aria-label="Seek"><div class="muted small np-times"><span id="nppos">${fmt(np.position_ms)}</span><span>${np.duration_ms ? fmt(np.duration_ms) : ''}</span></div></div>
            ${podEp ? `<div class="np-podcast-ctrls" role="group" aria-label="Episode controls"><button type="button" class="btn ghost sm" id="npback15" data-repeat aria-label="Back 15 seconds" title="Back 15 seconds">-15 s</button>${canSpeed ? `<button type="button" class="btn ghost sm" id="npspeed" aria-label="Playback speed ${esc(podRateText)}" title="Playback speed">${esc(podRateText)}</button>` : ''}<button type="button" class="btn ghost sm" id="npfwd30" data-repeat aria-label="Forward 30 seconds" title="Forward 30 seconds">+30 s</button></div>` : ''}
            <div class="np-transport" role="group" aria-label="Playback"><button class="icon-btn mode-btn" data-npt="shuffle" data-repeat aria-pressed="false" aria-label="Shuffle: off">${icon('shuffle')}</button><button class="icon-btn" data-npt="prev" data-repeat aria-label="Previous">${icon('prev')}</button><button class="icon-btn play" data-npt="toggle" data-repeat aria-label="${z.transport === 'playing' ? 'Pause' : 'Play'}">${icon(z.transport === 'playing' ? 'pause' : 'play')}</button><button class="icon-btn" data-npt="next" data-repeat aria-label="Next">${icon('next')}</button><button class="icon-btn mode-btn" data-npt="repeat" data-repeat aria-pressed="false" aria-label="Repeat: off">${icon('repeat')}</button></div>${(() => { const zv = zoneVolume(z); const iosReadOnly = !zv && z && z.id === BROWSER && !appVolume() && !browserVolumeWritable(); return zv ? `<div class="np-vol">${npMuteHtml(z)}<input type="range" id="npvol" ${volAttrsHtml(zv)} aria-label="Volume of ${esc(z.name)}"><span class="vol-level" data-vollevel="${esc(z.id)}"></span></div>` : iosReadOnly ? `<div class="np-vol">${npMuteHtml(z)}<span class="muted small">Use the volume buttons on your device</span></div>` : ''; })()}
            ${one ? '' : `<nav class="np-tabs" aria-label="More about this song">${npSheets().map((t) => tab(t, 'np-tab')).join('')}</nav>`}
          </section>
          ${one ? '' : `          <section class="np-sheet" ${sheet ? '' : 'hidden'} aria-label="${sheet ? esc(NP_SHEETS_ALL.find(([k]) => k === sheet)[1]) : ''}">
            <div class="np-strip"><div class="np-strip-art">${itemArt(it, '', npSvc(np))}</div><div class="np-strip-text"><div class="name">${np.stream_title ? esc(np.stream_title) : esc(itemName(it))}</div><div class="sub">${esc(it.artist || '')}</div></div><button class="icon-btn play" data-npt="toggle" data-repeat aria-label="${z.transport === 'playing' ? 'Pause' : 'Play'}">${icon(z.transport === 'playing' ? 'pause' : 'play')}</button></div>
            <div class="np-sheet-head"><span class="grab" aria-hidden="true"></span><div class="chips np-sheet-tabs" role="tablist" aria-label="More about this song">${npSheets().map((t) => tab(t, 'chip')).join('')}</div><button class="icon-btn np-sheet-close" id="npsheetclose" aria-label="Close the sheet" title="Close">${icon('close')}</button></div>
            <div class="np-sheet-body" role="tabpanel" id="npsheetpanel" ${sheet ? `aria-labelledby="nptab-${sheet}"` : ''} tabindex="-1">${sheet ? sheetBody(sheet) : ''}</div>
          </section>`}
        </div>
        ${one ? dockHtml() + bsheetHtml() : ''}
      </div>`;
    const sk = $('#npseek'); setFill(sk);
    // A track change: the last cover fades out over the new one, the title slides in; a sheet change
    // fades its panel in; the cover's rest state follows the transport
    // (each marker is kept in state for its animation's length: a second redraw can follow at once,
    // from the queue's refresh, and must not wipe it)
    const now = Date.now();
    if (prevUri && prevUri !== (it.uri || '')) state.npSwap = { at: now, src: prevSrc };
    const swap = state.npSwap && now - state.npSwap.at < 400;
    overlay.classList.toggle('np-swap', !!swap);
    if (swap) { const t = $('.np-titles', overlay); if (t) t.style.animationDelay = `-${now - state.npSwap.at}ms`; }
    overlay.classList.toggle('np-sheet-swap', !one && (sheet || '') !== (keep.sheet || ''));
    if (swap && state.npSwap.src) { const big = $('.np-big', overlay); if (big) { const old = new Image(); old.className = 'np-prev'; old.alt = ''; old.src = state.npSwap.src; old.style.animationDelay = `-${now - state.npSwap.at}ms`; old.onanimationend = () => old.remove(); big.appendChild(old); setTimeout(() => old.remove(), 1200); } }
    overlay.dataset.transport = z.transport || '';
    // A transport change that came with this redraw pops the play icon as the tick would
    if (prevTransport && prevTransport !== (z.transport || '')) state.npPop = now;
    if (state.npPop && now - state.npPop < 300) $$('[data-npt="toggle"] .ic', overlay).forEach((ic) => { ic.style.animationDelay = `-${now - state.npPop}ms`; ic.classList.add('swap'); });
    // (the tick doesn't redraw again for this item)
    renderNowPlaying.lastItem = it; renderNowPlaying.lastTitle = np.stream_title;
    renderNowPlaying.lastOutput = JSON.stringify(outputFacts(z));
    if (!one) {
      const tabs = $('.np-sheet-tabs', overlay); const on = tabs && $('.chip.on', tabs);
      if (tabs && on) {
        // (from where the last render's mark was, so it slides, measured again in the next frame: a
        // resize in between has the newer place; the first open draws it in place, no slide in)
        const was = state.npTabMark;
        if (was) { setNpTabMark(tabs, was); void on.offsetWidth; tabs.dataset.glide = ''; requestAnimationFrame(() => markNpTab(tabs, on)); } else markNpTab(tabs, on);
        if (npTabSized) [tabs, ...tabs.children].forEach((el) => npTabSized.observe(el, { box: 'border-box' }));
      }
    }
    if (npBodySized) npBodySized.disconnect();
    if (one) {
      syncNpBodyScroll();
      const body = $('.np2.compact .np-body', overlay); const player = body && $('.np-player', body);
      if (npBodySized && body && player) { npBodySized.observe(body); npBodySized.observe(player); }
    }
    // Now playing's own transport (phones: the mini player hides behind it)
    // Volume in Now playing (phones and windows under 760 px have none in the bar; UX sweep 11-01, A6):
    // it moves the bar's own slider, which sets the zone's volume
    const nv = $('#npvol', overlay); if (nv) { applyVol(nv, zoneVolume(z)); bindVolSlider(nv, currentZone); syncVolumeSliders(z); }
    else if (z && z.id !== BROWSER && isOwner() && !state.outputs && !state.outputsP) state.outputsP = loadOutputs().then(() => { if (!overlay.hidden) renderNowPlaying(); }).catch(() => {}).finally(() => { state.outputsP = null; });
    // (Mute: as the popover's, the zone's mute; a refused one puts the button back)
    const nm = $('#npmute', overlay); if (nm) nm.onclick = () => { if (!npDrawn || npDrawn.zone !== state.zone) { npStale(); return; } setZoneMute(currentZone(), nm.getAttribute('aria-pressed') !== 'true'); };
    // The bar's own handlers, called directly; the modes' state comes from renderModes (as the bar's)
    const npAct = { shuffle: toggleShuffle, repeat: cycleRepeat, prev: () => transport({ action: 'previous' }), toggle: (b) => { const p = transport({ action: 'toggle', shown: b.getAttribute('aria-label') }); const zt = currentZone(); if (zt) { const pl = zt.transport === 'playing'; const lbl = pl ? 'Pause' : 'Play'; const ic = icon(pl ? 'pause' : 'play'); $$('[data-npt="toggle"]', overlay).forEach((tb) => { if (tb.isConnected && tb.getAttribute('aria-label') !== lbl) { tb.setAttribute('aria-label', lbl); tb.innerHTML = ic; } }); } return p; }, next: () => transport({ action: 'next' }) };
    $$('[data-npt]', overlay).forEach((b) => b.onclick = () => { if (!npDrawn || npDrawn.zone !== state.zone) { npStale(); return; } return npAct[b.dataset.npt](b); });
    renderModes();
    const skipEpisode = (deltaMs) => {
      if (!npDrawn || npDrawn.zone !== state.zone) { npStale(); return; }
      if (!npOnSong()) { npStale(); return; }
      const cz = currentZone(); const cnp = cz && cz.now_playing; if (!cnp) return;
      const curMs = isBrowser() ? Math.round((browserTime() || 0) * 1000) : Number(cnp.position_ms || 0);
      const durMs = Number(cnp.duration_ms || (cnp.item && cnp.item.duration_ms) || 0);
      const nextMs = Math.max(0, durMs > 0 ? Math.min(durMs, curMs + deltaMs) : curMs + deltaMs);
      if (sk && !sk.dataset.dragging) {
        sk.value = String(durMs > 0 ? Math.round((nextMs / durMs) * 1000) : 0);
        setFill(sk);
        const posEl = $('#nppos', overlay); if (posEl) posEl.textContent = fmt(nextMs);
      }
      transport({ action: 'seek', position_ms: nextMs });
    };
    const b15 = $('#npback15', overlay); if (b15) b15.onclick = () => skipEpisode(-15000);
    const f30 = $('#npfwd30', overlay); if (f30) f30.onclick = () => skipEpisode(30000);
    const spd = $('#npspeed', overlay);
    if (spd) spd.onclick = () => {
      const curRate = podcastSpeed();
      const idx = POD_RATES.indexOf(curRate);
      const next = POD_RATES[(idx + 1) % POD_RATES.length];
      podcastSpeed(next);
      try { audioEl.playbackRate = next; if ('preservesPitch' in audioEl) audioEl.preservesPitch = true; } catch { /* unsupported */ }
      const label = `${next}×`;
      spd.textContent = label;
      spd.setAttribute('aria-label', `Playback speed ${label}`);
      mediaSessionPosition(true);
    };
    sk.addEventListener('input', () => { sk.dataset.dragging = '1'; setFill(sk); $('#nppos').textContent = fmt((sk.value / 1000) * (np.duration_ms || 0)); sk.setAttribute('aria-valuetext', np.duration_ms ? `${fmt((sk.value / 1000) * (np.duration_ms || 0))} of ${fmt(np.duration_ms)}` : fmt((sk.value / 1000) * (np.duration_ms || 0))); });
    // (a seek refused puts the thumb and the time back where the song is)
    const skBack = () => { sk.value = String(np.duration_ms ? Math.round((np.position_ms / np.duration_ms) * 1000) : 0); setFill(sk); $('#nppos').textContent = fmt(np.position_ms); sk.setAttribute('aria-valuetext', np.duration_ms ? `${fmt(np.position_ms)} of ${fmt(np.duration_ms)}` : fmt(np.position_ms)); };
    sk.addEventListener('change', () => { delete sk.dataset.dragging; if (!npOnSong()) { skBack(); npStale(); return; } transport({ action: 'seek', position_ms: Math.round((sk.value / 1000) * (np.duration_ms || 0)) }); });
    // (a drag that ends without a change, or is cancelled, lets go too)
    for (const ev of ['pointerup', 'pointercancel', 'touchend', 'touchcancel']) sk.addEventListener(ev, () => { setTimeout(() => { delete sk.dataset.dragging; }, 0); }, { passive: true });
    $('#npclose').onclick = () => toggleNowPlaying();
    $('#npzone').onclick = () => openZonePop('#npzone');
    const openSheet = (k) => {
      state.npSheet = k; renderNowPlaying(true);
      const f = $(`.np-sheet-tabs [data-npsheet="${npSheetNow()}"]`, overlay); if (f) f.focus({ preventScroll: true });
    };
    $$('[data-npsheet]', overlay).forEach((b) => b.onclick = () => openSheet(b.dataset.npsheet));
    // Tabs: arrow keys move between them (WAI-ARIA tabs)
    const stabs = $('.np-sheet-tabs', overlay); if (stabs) stabs.onkeydown = (e) => {
      const ks = npTabs().map(([k]) => k); const i = ks.indexOf(sheet); if (i < 0) return;
      const j = e.key === 'ArrowRight' ? (i + 1) % ks.length : e.key === 'ArrowLeft' ? (i - 1 + ks.length) % ks.length : e.key === 'Home' ? 0 : e.key === 'End' ? ks.length - 1 : -1;
      if (j >= 0) { e.preventDefault(); e.stopPropagation(); openSheet(ks[j]); }
    };
    const sclose = $('#npsheetclose'); if (sclose) sclose.onclick = () => { const was = sheet; state.npSheet = null; renderNowPlaying(true); const t = $(`.np-tabs [data-npsheet="${was}"]`, overlay) || $('.np-tabs [data-npsheet]', overlay); if (t) t.focus(); };
    // The quality line opens Details (the signal path)
    $('#npquality').onclick = () => openSheet('details');
    if (one) {
      // (the swipes are bound once, on the overlay: see npSwipes)
      const sh = $('.np-bsheet', overlay);
      if (sh && sheet) {
        $('#npgrab', sh).onclick = () => closeNpSheet();
        if (sheet === 'more') {
          const pb = $('#nppage', sh); if (pb) pb.onclick = () => setView('item', { kind: 'song', id: songPage });
          // More opened at a part (the quality line: Details; a link: Sources or Tags)
          if (state.npMoreAt && state.npMoreAt !== 'details' && keep.sheet !== 'more') { const part = $(`#nppart-${state.npMoreAt}`, sh); const body = $('.np-sheet-body', sh); if (part && body) body.scrollTop = part.offsetTop - body.offsetTop; }
          state.npMoreAt = null;
        }
      }
    }
    npMorePage = songPage; npMoreItem = it; npMoreSync();
    $('#npmore').onclick = (e) => showMenu(e.currentTarget, npMoreItems(e.currentTarget, songPage, it));
    // (the page opened replaces the one the focus came from: it goes to the mini player, as in setView)
    bindNpLinks(overlay, it, () => { npReturn = null; toggleNowPlaying(); });
    // (the row is busy until the zone answers, so a second press sends nothing; drawn again after it)
    // (a row plays its song where it is in the queue now: at the place it was drawn while that place
    // still holds it (one song queued twice on this device has one id), else where it went; the queue
    // may have changed since, as when another app replaced it and the new song is still opening.
    // A song gone is said; Now playing is drawn again, but not while its song is held for a new one)
    // (a row drawn for another zone than the one picked since plays nothing: Now playing is drawn again)
    $$('[data-npqi]', overlay).forEach((b) => b.onclick = () => {
      if (!npDrawn || npDrawn.zone !== state.zone) { npStale(); return; }
      const zq = (isBrowser() ? state.browserQueue : ((state.zones[state.zone] || {}).queue || state.queue)) || [];
      const d = Number(b.dataset.npqi); const id = b.dataset.npqid;
      const at = id == null || (zq[d] && String(zq[d].id) === id) ? d : zq.findIndex((x) => x.id != null && String(x.id) === id);
      if (at < 0) { toast('The queue has changed', 'error'); if (!npHeld()) renderNowPlaying(); return; }
      return transport({ action: 'play', index: at }).then(() => { setTimeout(() => { if (!overlay.hidden) renderNowPlaying(); }, 500); });
    });
    const qf = $('#npqfull'); if (qf) qf.onclick = () => setView('queue');
    const songKey = `${it.id}|${it.track_id}|${it.uri}`;
    if (npTagWait && npTagWait.song !== songKey) clearNpTagWait();
    // (a tag's button, its Try again and a source's Play from here belong to their song: another song's don't take the focus)
    const ofSong = (sel0) => (overlay.dataset.npuri !== (it.uri || '') && /#nptagretry|\[data-(nptagrm|np-tag|np-adding|tsugg|npswitch)=|\[data-npsugg-more\]/.test(sel0 || '') ? null : sel0);
    keep.focus = ofSong(keep.focus); if (state.npWant) state.npWant.focus = ofSong(state.npWant.focus);
    const sameZone = !npDrawn || npDrawn.zone === z.id;
    overlay.dataset.sheet = sheet || ''; overlay.dataset.npuri = it.uri || ''; npDrawn = { zone: z.id, id: it.id, uri: it.uri || '' }; overlay.dataset.layout = `${shellMode()}-${npCompact()}`; delete overlay.dataset.npidle;
    // (a song starting: a focus on a control only "Nothing playing" had (Queue, a phone's Sound) goes to Close, not to the page)
    const pendingWant = !wasIdle && !keep.focus && !keep.inside && (!document.activeElement || document.activeElement === document.body) && state.npWant && state.npWant.focus && state.npWant.song === songKey && Date.now() - state.npWant.at <= 3000 ? state.npWant : null;
    const focus = wasIdle && keep.focus && !$(keep.focus, overlay) ? '#npclose' : (keep.focus || (pendingWant && pendingWant.focus) || null);
    const sel = keep.focus ? (keep.sel || null) : (pendingWant && pendingWant.sel) || null;
    state.npWant = { gen, song: songKey, at: pendingWant ? pendingWant.at : Date.now(), scroll: sameZone && sheet && keep.sheet === sheet ? keep.scroll : null, lyric: sameZone && sheet === 'lyrics' && keep.sheet === 'lyrics' ? keep.lyric : null, focus, sel, kept: !!keep.focus };
    if (one && sameZone) npPanes().forEach((el, i) => { if (keep.panes[i]) el.scrollTop = keep.panes[i]; }); // (its rows are as high as they get by now)
    npRestore();
    if ((sheet === 'sources' || (one && sheet === 'more')) && songPage) fillNpSources(songPage, gen);
    // Back closes an open sheet first: its layer is registered whenever one shows (a resize into the
    // phone arrangement with a sheet chosen shows one too), and dropped when none does
    { const k = transients.indexOf(npSheetTr); if (one && sheet) { if (k < 0 && state.npSheetClosing !== sheet) { transients.push(npSheetTr); pushTransient(true); } } else if (k >= 0) { transients.splice(k, 1); popTransient(true); } }
    fillNpPubky(it, gen);
    if (sheet === 'lyrics' && !overlay.hidden && offers('lyrics')) loadLyrics(it, np.duration_ms);
    else lyricsErr = null;
    setArtTint();
    npRestore();
    npSoundOpener();
    if (barWas) barGone(); else barFocusOut();
    refreshSleep();
  };
  // Now playing's swipes on a phone, bound once on the overlay (a render replaces everything in it, and
  // the gesture must survive that): on the first screen down closes Now playing, up opens Up next, and
  // the cover goes to the next song left and the previous one right, following the finger; on the
  // sheet a swipe down on its head closes it, and sideways anywhere on it moves between its tabs
  {
    const npStep = (d) => { const ks = npCompactTabs().map(([k]) => k); const j = ks.indexOf(state.npSheet) + d; if (j >= 0 && j < ks.length) { state.npSheet = ks[j]; renderNowPlaying(true); const f = $(`.np-sheet-tabs [data-npsheet="${ks[j]}"]`, overlay); if (f) f.focus({ preventScroll: true }); } };
    // (where the press was, decided when it happens: the sheet's list can be redrawn under the finger,
    // Sources when its answer comes, and then the pressed element is no longer in the sheet)
    const origin = (e) => (e.target.closest('.np-sheet-head') ? 'head' : e.target.closest('.np-bsheet') ? 'sheet' : e.target.closest('.np-big') ? (e.target.closest('.np-scroll') ? 'cover-scroll' : 'cover') : e.target.closest('.np2.compact.np-scroll .np-body') ? 'body-scroll' : 'screen');
    const inSheet = (o) => o === 'head' || o === 'sheet';
    resetNpSwipe = swipeable(overlay, {
      when: () => npCompact() && !!$('.np2.compact:not(.np-idle)', overlay),
      onActive: (id) => { npSwipeId = id; },
      origin,
      seek: (e) => (!state.npSheet ? e.target.closest('#npseek') : null),
      scroll: () => (!state.npSheet ? npScroller() : null),
      move: (e) => (!state.npSheet && (origin(e) === 'cover' || origin(e) === 'cover-scroll') ? $('.np-big', overlay) : null),
      x: (e) => (state.npSheet ? inSheet(origin(e)) : !!e.target.closest('.np-big')),
      left: (o) => { if (inSheet(o)) npStep(1); else if (o === 'cover' || o === 'cover-scroll') { $('#next').click(); setTimeout(renderNowPlaying, 400); } },
      right: (o) => { if (inSheet(o)) npStep(-1); else if (o === 'cover' || o === 'cover-scroll') { $('#prev').click(); setTimeout(renderNowPlaying, 400); } },
      up: (o) => { if (!state.npSheet && !inSheet(o) && o !== 'cover-scroll' && o !== 'body-scroll') { state.npSheet = 'queue'; renderNowPlaying(true); const f = $('.np-sheet-tabs [data-npsheet="queue"]', overlay); if (f) f.focus({ preventScroll: true }); } },
      down: (o) => { if (o === 'head') closeNpSheet(); else if (!inSheet(o) && !state.npSheet && o !== 'cover-scroll' && o !== 'body-scroll') toggleNowPlaying(); },
    });
  }
  // Put back what the last render had (scroll, focus) once the content it needs is there; for that
  // render only, and only in its first seconds so a late answer never yanks the view
  const npRestore = () => {
    const w = state.npWant; if (!w || w.gen !== npGen || Date.now() - w.at > 3000) return;
    const body = $('.np-sheet-body', overlay); if (body && w.scroll != null && body.scrollHeight - body.clientHeight >= w.scroll) { body.scrollTop = w.scroll; w.scroll = null; }
    const lines = $('.lyric-lines', overlay);
    if (lines && w.lyric != null) {
      const next = Math.max(0, w.lyric);
      if (lines.scrollTop !== next) {
        lines.dataset.restoring = '1';
        lines.scrollTop = next;
        // (scroll fires asynchronously before rAF; keep the guard off real user input)
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(() => { delete lines.dataset.restoring; }, 0));
        setTimeout(() => { delete lines.dataset.restoring; }, 1000);
      }
      w.lyric = null;
    }
    const free = !document.activeElement || document.activeElement === document.body || !overlay.contains(document.activeElement); // never take focus someone has moved since
    if (w.focus && free) {
      const f = $(w.focus, overlay);
      if (f && !f.hidden && !f.disabled && f.getClientRects().length > 0 && !f.closest('[hidden], [inert]')) {
        f.focus({ preventScroll: true });
        if (f.id === 'nptagadd') {
          if (w.sel) { try { f.setSelectionRange(...w.sel); } catch { /* no caret */ } }
          else f.setSelectionRange(f.value.length, f.value.length);
        }
        w.focus = null;
      }
    }
  };
  // A change of arrangement (rotating a phone, resizing a window) redraws an open Now playing (a
  // resize that keeps it moves the open tab's line by npTabSized, as the tabs rewrap)
  window.addEventListener('resize', () => {
    if (overlay.hidden || !overlay.dataset.layout) return;
    if (overlay.dataset.layout !== `${shellMode()}-${npCompact()}`) renderNowPlaying();
  });
  // The Sources sheet: where else this song plays (the song page's "also on")
  const npSrcCache = new Map(); const npSrcPending = new Map();
  const fillNpSources = async (songPage, gen = npGen) => {
    let pg = npSrcCache.get(songPage);
    if (!pg) {
      let req = npSrcPending.get(songPage);
      if (!req) { req = api('GET', `/item/song/${encodeURIComponent(songPage)}`).catch(() => null).finally(() => npSrcPending.delete(songPage)); npSrcPending.set(songPage, req); }
      pg = await req;
      if (pg && !pg.reading && !pg.pending) { npSrcCache.set(songPage, pg); if (npSrcCache.size > 50) npSrcCache.delete(npSrcCache.keys().next().value); }
    }
    const box = $('#npsources', overlay); if (!box || gen !== npGen) return;
    // Play from another source (TASK-pinakes-social-ux A4): the same song, where it is, on a node
    // zone; only from the library or a service that is on and working here (a source the node
    // can't play would leave the zone stopped)
    const rk = await loadSvcRank().catch(() => null);
    if (!$('#npsources', overlay) || gen !== npGen) return;
    const also = rankSvc(((pg && pg.also_on) || []).filter((v) => !v.maybe), (v) => srcSvc(v.source), rk || undefined);
    const z0 = currentZone(); const cur = z0 && z0.now_playing ? z0.now_playing.item : null;
    // Full songs only: a service that gives 30 s previews here, or YouTube (only This browser plays it),
    // would swap the song for something less
    const previewOnly = (svc) => /^previews\b/i.test(String(((state.sources || []).find((x) => x.id === svc) || {}).status || ''));
    const canPlay = (v) => { const svc = srcSvc(v.source); if (svc === 'youtube' || /^youtube:/.test(switchUri(v) || '') || previewOnly(svc)) return false; return rk ? rk.healthy.has(svc) : svc === 'library'; };
    const canSwitch = (v) => !isBrowser() && cur && switchUri(v) && switchUri(v) !== cur.uri && canPlay(v);
    box.innerHTML = (also.length ? `<div class="list">${also.map((v, k) => `<div class="list-row">${svcBadge(srcSvc(v.source))}<span class="grow name">${esc(v.label || srcName(srcSvc(v.source)))}</span>${canSwitch(v) ? `<button class="btn sm" data-npswitch="${k}" aria-label="Play from here: ${esc(v.label || srcName(srcSvc(v.source)))}">${icon('play')} Play from here</button>` : ''}${webUrl(v.url) ? `<a class="icon-btn" href="${esc(webUrl(v.url))}" target="_blank" rel="noopener" aria-label="Open in ${esc(v.label || v.source)} (new tab)" title="Open in ${esc(v.label || v.source)} (new tab)">${icon('external')}</a>` : ''}</div>`).join('')}</div>` : '<p class="muted">No other sources found for this song.</p>')
      + ($('.np-bsheet', overlay) ? '' : `<div class="np-sheet-foot"><button class="btn sm ghost" id="npsongpage">${icon('compass')} Go to song page</button></div>`);
    const sp = $('#npsongpage', overlay); if (sp) sp.onclick = () => setView('item', { kind: 'song', id: songPage });
    $$('[data-npswitch]', box).forEach((b) => b.onclick = () => switchSource(also[Number(b.dataset.npswitch)], b, cur.id));
    npRestore();
  };
  // What a source's entry plays as in a queue: a library track, a service's own uri, a YouTube video
  const switchUri = (v) => (v.uri && (v.source !== 'library' || v.uri.startsWith('track:')) ? v.uri : ytOf(v.url) ? `youtube:video:${ytOf(v.url)}` : null);
  // The playing song moves to another source at the same position: the zone's queue is loaded
  // again with that one item swapped (repeat, radio and paused-or-playing stay)
  // `itemId`: the song the sheet was drawn for; if another one plays by now, nothing changes
  const switchSource = async (v, b, itemId) => {
    const zone = state.zone; const uri = switchUri(v);
    const playingIt = () => { const z = state.zones[zone]; return z && z.now_playing && z.now_playing.item.id === itemId ? z : null; };
    if (!uri || !playingIt()) { toast('Another song is playing now: open Sources again', 'error'); return; }
    const name = v.label || srcName(srcSvc(v.source));
    b.disabled = true; b.innerHTML = '<span class="spin"></span> Switching…';
    const z0 = playingIt(); const version = z0.queue_version;
    const wait = z0.transport === 'playing' ? startWait('play', zone, `${z0.now_playing.item.title || ''} · from ${name}`, true, true, false) : null;
    try {
      // (read and loaded in one turn of the zone, so nothing of its queue changes in between)
      const zs = await zoneOp(zone, async (t) => {
        let queue = await api('GET', `/zones/${encodeURIComponent(zone)}/queue`, undefined, { signal: t.signal });
        // The queue changed meanwhile (a song added elsewhere): read it again, so nothing is lost
        if (state.zones[zone] && state.zones[zone].queue_version !== version) queue = await api('GET', `/zones/${encodeURIComponent(zone)}/queue`, undefined, { signal: t.signal });
        const at = queue.findIndex((q) => q.id === itemId);
        const z = playingIt();
        if (at < 0 || !z) throw new Error('another song is playing now: open Sources again');
        // The new source's own cover and length: the old item's cover stays only between two items
        // of the same service (a library file shows its album's); the length comes with the source
        const scheme = (u) => String(u || '').split(':')[0];
        const items = queue.map((q, k) => (k === at ? { ...q, uri, image: scheme(uri) !== 'track' && scheme(uri) === scheme(q.uri) ? q.image || null : null, duration_ms: null } : q));
        // (the start's 20 s run from here, after the reads; the song it replaces is the one playing now)
        if (wait) startSending(wait, zone);
        return api('POST', `/zones/${encodeURIComponent(zone)}/load`, { items, index: at, position_ms: z.now_playing.position_ms || 0, transport: z.transport === 'paused' ? 'paused' : 'playing', repeat: z.repeat || 'off', radio: !!z.radio }, { signal: t.signal });
        // (no shuffle: the node would draw the queue again from its play order, songs heard included;
        // keeping the mode with its order needs a node call that swaps one item's source in place)
      });
      // The zone's answer says whether the new source plays (a paused zone sends no event to wait for)
      if (zs && zs.id) state.zones[zs.id] = zs;
      if (zs && zs.error) throw new Error(zs.error);
      // (the node took the load: a zone playing another song now ends the wait, here or by its event)
      if (wait) startSent(wait);
      toast(`Playing from ${name}`);
      refreshQueue();
    } catch (e) { if (wait) startFail(e.message, true, wait); toast(e.message, 'error'); if (b.isConnected) { b.disabled = false; b.innerHTML = `${icon('play')} Play from here`; } }
  };
  // Sleep timer per zone (node zones through the API, the browser zone locally).
  const sleepLabel = () => { const at = state.sleepAt[state.zone]; if (!at || at <= Date.now()) return 'Sleep'; const m = Math.ceil((at - Date.now()) / 60000); return `Sleep in ${m} min`; };
  const setSleep = async (seconds) => {
    if (isBrowser()) {
      clearTimeout(state.browserSleepTimer);
      if (seconds) { state.sleepAt[BROWSER] = Date.now() + seconds * 1000; state.browserSleepTimer = setTimeout(() => { browserPause(); delete state.sleepAt[BROWSER]; renderNowPlaying(); }, seconds * 1000); } else delete state.sleepAt[BROWSER];
      clearPreload(); maybePreloadNext();
      toast(seconds ? `Sleeping in ${Math.round(seconds / 60)} minutes` : 'Sleep timer off'); renderNowPlaying(); return;
    }
    if (!needZone(state.zone)) return;
    try { const v = await api('PUT', `/zones/${encodeURIComponent(state.zone)}/sleep`, { seconds }); if (v.ends_at_ms) state.sleepAt[state.zone] = v.ends_at_ms; else delete state.sleepAt[state.zone]; toast(seconds ? `Sleeping in ${Math.round(seconds / 60)} minutes` : 'Sleep timer off'); renderNowPlaying(); } catch (e) { toast(e.message, 'error'); }
  };
  const refreshSleep = async () => {
    if (isBrowser()) return;
    try { const v = await api('GET', `/zones/${encodeURIComponent(state.zone)}/sleep`); if (v.ends_at_ms) state.sleepAt[state.zone] = v.ends_at_ms; else delete state.sleepAt[state.zone]; } catch { /* keep */ }
  };
  // Lyrics for the playing library track (tags or a sidecar .lrc); synced lines follow the position.
  const trackIdOf = (it) => { const m = /^track:(\d+)$/.exec(it && it.uri || ''); return m ? Number(m[1]) : null; };
  // (a lookup asks LRCLIB up to four times, 6 s each; one with no answer by then ends in Try again, as every
  // later draw of the sheet waits for the same request)
  const LYRICS_MS = 30000;
  const lyricsPending = new Map();
  let lyricsErr = null;
  const renderLyrics = (l, err = null, focusRetry = false) => {
    const box = $('#nplyrics'); if (!box) return;
    const none = $('#nplyricsnone');
    const inst = $('#nplyricsinst');
    const fail = $('#nplyricsfail');
    const ld = $('#nplyricsload'); if (ld) ld.hidden = true;
    const isInst = !err && !!(l && l.instrumental);
    const isFound = !err && !!l && !isInst;
    if (none) none.hidden = isFound || isInst || !!err;
    if (inst) inst.hidden = !isInst;
    if (fail) {
      fail.hidden = !err;
      const retry = $('#nplyricsretry', fail);
      if (retry) {
        retry.onclick = () => {
          const z = currentZone(); const np = z && z.now_playing; const it = np && np.item;
          if (!it) return;
          state.lyrics.delete(lyricsKey(it));
          lyricsErr = null;
          if (ld) ld.hidden = false;
          fail.hidden = true;
          return loadLyrics(it, np.duration_ms, true);
        };
        if (err && focusRetry && (!document.activeElement || document.activeElement === document.body || !overlay.contains(document.activeElement))) {
          retry.focus({ preventScroll: true });
        }
      }
    }
    setTimeout(npRestore, 0);
    if (!isFound) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    const off = state.lyricsOffset || 0;
    // (one heading: the sheet's tab says Lyrics; this row says how they are timed and where from,
    // with the timing nudge as two full-size buttons on its right)
    const how = [l.synced ? 'Synced' : '', l.source === 'lrclib' ? 'from <a class="muted" href="https://lrclib.net" target="_blank" rel="noopener">LRCLIB</a>' : ''].filter(Boolean).join(' · ');
    box.innerHTML = `<div class="lyric-head"><span class="muted small lyric-how">${how}</span>${l.synced ? `<span class="lyric-nudge"><span class="muted small lyric-off">${off ? `${off > 0 ? '+' : ''}${(off / 1000).toFixed(1)} s` : ''}</span><button class="icon-btn" data-lnudge="-500" title="Lines earlier (0.5 s)" aria-label="Show lines half a second earlier">−</button><button class="icon-btn" data-lnudge="500" title="Lines later (0.5 s)" aria-label="Show lines half a second later">+</button></span>` : ''}</div><div class="lyric-lines${l.synced ? ' synced' : ''}">${l.lines.map((ln) => `<p class="lyric-line" ${ln.ms != null ? `data-ms="${ln.ms}" role="button" tabindex="0" title="Play from here"${ln.text ? '' : ' aria-label="Instrumental: play from here"'}` : ''}>${esc(ln.text) || icon('notes')}</p>`).join('')}</div>`;
    // Synced: a tap on a line plays from it; a scroll by hand pauses the following for a few seconds
    const lines = $('.lyric-lines', box);
    if (l.synced && lines) {
      // (a line the listener chose is followed at once: the hold their tap set is over)
      // (the hold their tap set is over once the seek has landed: not before, or the panel would
      // first go back to the old line)
      // (only the hold of that tap: a scroll by hand while the seek is on its way is newer, and stays)
      const seekTo = (ln) => { if (!npOnSong()) { npStale(); return Promise.resolve(); } const stamp = state.lyricsUser; return Promise.resolve(transport({ action: 'seek', position_ms: Math.max(0, Number(ln.dataset.ms) + (state.lyricsOffset || 0)) })).finally(() => { if (state.lyricsUser === stamp) { state.lyricsHold = 0; state.lyricsUser = 0; } }); };
      lines.addEventListener('click', (e) => { const ln = e.target.closest('.lyric-line[data-ms]'); if (ln) seekTo(ln); });
      // (Space and Enter on a line are the line's: the page's Space is play/pause)
      lines.addEventListener('keydown', (e) => { if (e.key !== 'Enter' && e.key !== ' ') return; const ln = e.target.closest('.lyric-line[data-ms]'); if (ln) { e.preventDefault(); e.stopPropagation(); seekTo(ln); } });
      // A scroll counts as the listener's only right after their touch, wheel or key: the page's own
      // scrolls (the follower, a redraw putting the place back) don't hold the following off
      // (the listener's own input holds at once, and a scroll right after it holds again)
      const mine = () => {
        // Cancel an active smooth follow scroll so wheel or touch input isn't overridden by its remaining frames.
        if (lines.dataset.auto) { try { lines.scrollTo({ top: lines.scrollTop, behavior: 'auto' }); } catch { /* jsdom */ } }
        delete lines.dataset.restoring; delete lines.dataset.auto; clearTimeout(lines.autoT); state.lyricsUser = Date.now(); state.lyricsHold = Date.now() + 4000;
      };
      lines.addEventListener('touchstart', mine, { passive: true });
      lines.addEventListener('touchmove', mine, { passive: true });
      lines.addEventListener('wheel', mine, { passive: true });
      lines.addEventListener('focusin', mine);
      lines.addEventListener('keydown', (e) => { if (/^(Arrow|Page|Home|End)/.test(e.key)) mine(); });
      lines.addEventListener('scroll', () => { if (lines.dataset.auto || lines.dataset.restoring) return; if (state.lyricsUser && Date.now() - state.lyricsUser < 1500) state.lyricsHold = Date.now() + 4000; }, { passive: true });
      const z = currentZone(); const np = z && z.now_playing;
      if (np && np.position_ms != null) followLyrics(np.position_ms, true);
    }
  };
  // Library songs: their own lyrics, else LRCLIB (the node decides); streamed songs: LRCLIB by title
  const lyricsKey = (it) => { const id = trackIdOf(it); return id != null ? `t${id}` : it && it.title && it.artist ? `s${it.uri || ''}|${it.title}|${it.artist}` : null; };
  const loadLyrics = async (it, durMs = null, fromRetry = false) => {
    const key = lyricsKey(it); const id = trackIdOf(it);
    if (lyricsErr && lyricsErr.key !== key) lyricsErr = null;
    if (!key || (it && it.stream && /^https?:/.test(it.uri || '') && it.album === 'Internet radio')) { renderLyrics(null); return; }
    if (state.lyrics.has(key)) { renderLyrics(state.lyrics.get(key)); return; }
    if (!fromRetry && lyricsErr && lyricsErr.key === key) { renderLyrics(null, lyricsErr.err); return; }
    let req = lyricsPending.get(key);
    if (!req) {
      const dur = Math.round((it && it.duration_ms) || durMs || 0);
      const p = id != null
        ? apiTimed('GET', `/library/tracks/${id}/lyrics`, LYRICS_MS)
        : apiTimed('GET', `/lyrics?${new URLSearchParams({ title: it.title, artist: String(it.artist), ...(it.album ? { album: it.album } : {}), ...(dur ? { duration_ms: String(dur) } : {}) })}`, LYRICS_MS);
      req = p.then(
        (l) => ({ ok: true, val: l && l.instrumental ? { instrumental: true, source: l.source || 'lrclib' } : l }),
        (e) => {
          if (e && e.status === 404) {
            const inst = !!(e.body && e.body.instrumental);
            return { ok: true, val: inst ? { instrumental: true, source: e.body.source || 'lrclib' } : null };
          }
          return { ok: false, err: e };
        },
      ).finally(() => { if (lyricsPending.get(key) === req) lyricsPending.delete(key); });
      lyricsPending.set(key, req);
    }
    const res = await req;
    if (res.ok) { state.lyrics.set(key, res.val); if (lyricsErr && lyricsErr.key === key) lyricsErr = null; }
    else lyricsErr = { key, err: res.err };
    if (lyricsKey(currentNowPlayingItem()) === key && !overlay.hidden && npSheetNow() === 'lyrics') {
      if (res.ok) { state.lyricsOffset = 0; renderLyrics(res.val); }
      else renderLyrics(null, res.err, fromRetry);
    }
  };
  document.addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('[data-lnudge]'); if (!b) return; state.lyricsOffset = (state.lyricsOffset || 0) + Number(b.dataset.lnudge); const it = currentNowPlayingItem(); const l = state.lyrics.get(lyricsKey(it)); if (l) renderLyrics(l); });
  const currentNowPlayingItem = () => { const z = currentZone(); return z && z.now_playing ? z.now_playing.item : null; };
  const followLyrics = (positionMs, markOnly = false) => {
    const lines = $$('#nplyrics .lyric-line[data-ms]'); if (!lines.length) return;
    const at = positionMs - (state.lyricsOffset || 0);
    let k = -1; for (let i = 0; i < lines.length; i++) { if (Number(lines[i].dataset.ms) <= at) k = i; else break; }
    const cur = k >= 0 ? lines[k] : null;
    // The current line, its neighbours by distance (dimmer the further away)
    lines.forEach((ln, i) => { const d = k < 0 ? 9 : Math.abs(i - k); ln.classList.toggle('on', d === 0); ln.classList.toggle('near1', d === 1); ln.classList.toggle('near2', d === 2); });
    if (!cur || markOnly) return;
    // The box keeps the current line about a third of the way down (only the lyrics' own box
    // scrolls: on a phone's one screen the page holds them too); a scroll by hand holds it off for
    // a few seconds, then it eases back
    const box = cur.closest('.lyric-lines'); if (!box || !box.clientHeight) return;
    const held = state.lyricsHold && Date.now() < state.lyricsHold;
    if (held) { delete cur.dataset.seen; return; }
    if (!cur.dataset.seen) {
      lines.forEach((ln) => delete ln.dataset.seen); cur.dataset.seen = '1';
      const maxScroll = Math.max(0, box.scrollHeight - box.clientHeight);
      const goal = Math.max(0, Math.min(maxScroll, cur.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - box.clientHeight / 3 + cur.offsetHeight / 2));
      if (Math.abs(box.scrollTop - goal) >= 1) {
        box.dataset.auto = '1'; clearTimeout(box.autoT);
        try { box.scrollTo({ top: goal, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); } catch { /* jsdom */ }
        box.autoT = setTimeout(() => {
          delete box.dataset.auto;
          // If the smooth scroll was cancelled before reaching its target (and no manual hold began),
          // allow the next tick to try this line again instead of stalling until the next line.
          if (cur.isConnected && Math.abs(box.scrollTop - goal) > 10 && !(state.lyricsHold && Date.now() < state.lyricsHold)) delete cur.dataset.seen;
        }, 700);
      }
    }
  };
  // Keep the overlay's progress moving without rebuilding it on every tick.
  setInterval(() => {
    if (overlay.hidden) return;
    const z = currentZone(); const np = z && z.now_playing; const s = $('#npseek');
    // (opened with nothing playing, it is drawn again when a song starts: this browser's zone sends no event for it)
    if (np && !s) { renderNowPlaying(); return; }
    if (!np || !s || s.dataset.dragging) return;
    if (!npOnSong() || np.item.id !== (renderNowPlaying.lastItem || {}).id || np.stream_title !== renderNowPlaying.lastTitle || JSON.stringify(outputFacts(z)) !== renderNowPlaying.lastOutput) { renderNowPlaying(); }
    if (state.npNeedsRedraw && (!npOnSong() || np.stream_title !== renderNowPlaying.lastTitle)) return;
    if (np && s && !s.dataset.dragging) { const words = np.duration_ms ? `${fmt(np.position_ms)} of ${fmt(np.duration_ms)}` : fmt(np.position_ms); if (s.getAttribute('aria-valuetext') !== words) s.setAttribute('aria-valuetext', words); }
    if ((z.transport || '') !== (overlay.dataset.transport || '')) {
      if (npPress) { state.npNeedsRedraw = true; }
      else {
        overlay.dataset.transport = z.transport || '';
        const playing = z.transport === 'playing';
        $$('[data-npt="toggle"]', overlay).forEach((b) => { b.innerHTML = icon(playing ? 'pause' : 'play'); b.setAttribute('aria-label', playing ? 'Pause' : 'Play'); const ic = $('.ic', b); if (ic) ic.classList.add('swap'); });
      }
    }
    s.value = np.duration_ms ? Math.round((np.position_ms / np.duration_ms) * 1000) : 0; setFill(s);
    const p = $('#nppos'); if (p) wordsIn(p, fmt(np.position_ms));
    followLyrics(np.position_ms);
    if (!state.npNeedsRedraw) renderNowPlaying.lastItem = np.item;
  }, 500);

