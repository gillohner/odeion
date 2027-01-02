  // Words that change by themselves every second (track times, job progress, connection line) update
  // the sole text node in place so replacing it doesn't restyle a 2 000-row list on screen.
  const wordsIn = (el, s) => { if (!el) return; const v = s == null ? '' : String(s); const t = el.firstChild; if (!t || t !== el.lastChild || t.nodeType !== 3) { if (el.textContent !== v) el.textContent = v; } else if (t.data !== v) t.data = v; };
  // One place for the toast on a phone (owner's recording, 2026-11-08: it floated mid-screen): 8 px
  // above the highest bar at the bottom (the mini player, the tabs, a selection's) or the keyboard,
  // whichever is higher; 16 px above the screen's bottom when none shows. When compact Now playing
  // shows a song without a bottom sheet, place it 8 px above the title row (over the cover) so it
  // covers neither the bottom dock, volume, transport, seek bar, quality button, nor title row.
  // Wider screens: the CSS.
  // (the connection bar, when it sits above those bars, counts as one: the toast goes 8 px above it)
  const bottomBars = () => ['.player', '#bottomnav'].map((q) => document.querySelector(q)).filter((el) => el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
  const selBars = () => [...document.querySelectorAll('.selbar')].filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
  const npToastTarget = (t) => {
    if (t && t.parentElement && t.parentElement !== document.body) return null;
    const ov = document.getElementById('nowplaying');
    if (!ov || ov.hidden || ov.querySelector('.np-bsheet:not([hidden])')) return null;
    const dock = ov.querySelector('.np2.compact .np-dock');
    if (!dock || !dock.getClientRects().length || getComputedStyle(dock).visibility === 'hidden') return null;
    const row = ov.querySelector('.np2.compact .np-titlerow');
    return row && row.getClientRects().length ? row : null;
  };
  const topOf = (el) => el.getBoundingClientRect().top;
  const kbHeight = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--kb')) || 0;
  const placeToast = (t) => {
    const th = Math.ceil(t.getBoundingClientRect().height || t.offsetHeight);
    const npTarget = npToastTarget(t);
    if (npTarget) {
      let topFloor = 0;
      const npTop = document.querySelector('#nowplaying .np-top');
      if (npTop && npTop.getClientRects().length && getComputedStyle(npTop).visibility !== 'hidden') {
        topFloor = Math.max(topFloor, npTop.getBoundingClientRect().bottom);
      }
      const cb = document.getElementById('connbar');
      if (cb && !cb.hidden && !cb.classList.contains('low') && connbarSeen(cb) && cb.getClientRects().length && getComputedStyle(cb).visibility !== 'hidden') {
        topFloor = Math.max(topFloor, cb.getBoundingClientRect().bottom);
      }
      const want = Math.max(window.innerHeight - topOf(npTarget) + 8, kbHeight() + 8, 16);
      const cap = Math.max(16, window.innerHeight - th - topFloor - 8);
      t.style.bottom = `${Math.min(want, cap)}px`;
      return;
    }
    if ((document.documentElement.dataset.shell || 'desktop') !== 'phone') { t.style.bottom = ''; return; }
    let top = Math.min(window.innerHeight, ...bottomBars().map(topOf), ...selBars().map(topOf));
    // (its place, not its drawn box: that slides 6 px while it fades in; and only once it shows: a
    // drop shorter than its 2 s wait moved the toast up and back for nothing)
    const cb = document.getElementById('connbar');
    if (cb && !cb.hidden && cb.classList.contains('low') && connbarSeen(cb)) top = Math.min(top, window.innerHeight - parseFloat(cb.style.getPropertyValue('--connbar-bottom')) - cb.offsetHeight);
    // (never higher than leaves the toast whole on the screen: over a selection's bar on a very short one,
    // or a short one with a large font, it went off the top)
    t.style.bottom = `${Math.max(16, Math.min(Math.max(window.innerHeight - top + 8, kbHeight() + 8), window.innerHeight - th - 8))}px`;
  };
  // The connection bar on a phone (node gone: "Reconnecting…" and Retry now): 8 px above the mini
  // player and the tabs (and a selection's bar), or the keyboard, the width of the screen less 16 px,
  // as the toast. At the top it covered the search field and Help. Now playing hides those bars:
  // there it stays at the top, in the gap between Close and Queue. Once it shows (its fade-in has
  // begun: seen) the page's foot gets its room (--connbar-room), so the last row still scrolls out
  // from under it. Called whenever it shows, the shell changes or the bars may have moved.
  // (its bottom is --connbar-bottom, which only the phone's .low rule reads: a switch to the wider
  // shell before this runs again leaves no stretched bar)
  const connbarSeen = (cb) => cb.dataset.seen === '1' || getComputedStyle(cb).animationName === 'none';
  // (a YouTube or TIDAL panel open above the mini player counts as a bar too: the bar was under it,
  // and Retry now with it; the page's foot then makes room for the panel too. Not on Now playing,
  // whose sheet covers the panel: there it stays at the top. Nor where the bar would not fit between
  // the panel and the top bar (a short screen, a phone on its side: it went off the top or over the
  // search field): there it goes to the top too. The page's foot makes room for an open panel
  // whether or not the bar shows (its last songs were under the panel, out of reach): 8 px above it)
  const embedPanels = () => [...document.querySelectorAll('.embedpanel')].filter((el) => !el.hidden && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
  let connbarWas = '';
  let onConnbarPlace = null;
  const placeConnbar = () => {
    const cb = document.getElementById('connbar'); if (!cb) return;
    const root = document.documentElement;
    if (cb.hidden) delete cb.dataset.seen;
    const bars = root.dataset.shell === 'phone' ? [...bottomBars(), ...selBars()] : [];
    const kbLow = root.dataset.shell === 'phone' && document.body.classList.contains('kb-open') && !document.body.classList.contains('np-open');
    let bottom = null; let lift = 0;
    if (bars.length || kbLow) {
      const low = bars.length ? Math.min(...bars.map(topOf)) : window.innerHeight;
      const top = Math.min(low, ...embedPanels().map(topOf));
      lift = low - top;
      if (!cb.hidden) bottom = Math.max(window.innerHeight - top + 8, kbHeight() + 8, 16);
      if (bottom != null) {
        const floor = Math.max(0, ...['.topbar', '#main > .stickyhead:not([hidden])', '#main > .libnav']
          .map((q) => document.querySelector(q))
          .filter((el) => el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
          .map((el) => el.getBoundingClientRect().bottom));
        if (window.innerHeight - bottom - cb.offsetHeight < floor + 8) bottom = null;
      }
    }
    if (bottom == null) { cb.classList.remove('low'); cb.style.removeProperty('--connbar-bottom'); }
    else { cb.classList.add('low'); cb.style.setProperty('--connbar-bottom', `${bottom}px`); }
    let embedLeft = false;
    if (root.dataset.shell === 'phone' && bottom == null && document.body.classList.contains('np-open')) {
      const ep = document.getElementById('embedpanel');
      const nc = document.getElementById('npclose');
      if (ep && !ep.hidden && ep.getClientRects().length) {
        const epTop = ep.getBoundingClientRect().top;
        // (within Now playing, which starts at the window's top: it slides in, and its button with it)
        const ncMid = nc && nc.getClientRects().length ? nc.getBoundingClientRect().top - document.getElementById('nowplaying').getBoundingClientRect().top + nc.offsetHeight / 2 : 0;
        embedLeft = epTop <= ncMid;
      }
    }
    cb.classList.toggle('embed-left', embedLeft);
    // (on a narrow screen or with large text, "Reconnecting…" or "Node offline · retrying in N s"
    // clips down to a single letter or nothing; show "Offline" whole while keeping the full text in
    // .connbar-text so a wider screen or shorter state restores it. Where not even that fits beside
    // Retry now, the dot alone)
    const cut = (q) => { const el = cb.querySelector(q); return !!el && el.scrollWidth > el.clientWidth + 1; };
    cb.classList.remove('short', 'tiny');
    if (root.dataset.shell === 'phone' && !cb.hidden && cb.getClientRects().length && cut('.connbar-text')) {
      cb.classList.add('short');
      if (cut('.connbar-word')) cb.classList.add('tiny');
    }
    // (the page's foot: the bar's room once it shows low, over the panel's; else the panel's alone.
    // Either at most what leaves 48 px between the page's scroll paddings: on a short screen the panel
    // covers nearly all of it, and scroll paddings taller than the page put a control scrolled into
    // view off its top; the bar's room alone (a phone on its side, split screen, while selecting) made
    // the page's padding taller than the page, which then reached over the tabs. The page's height is
    // from its top to the bars at the bottom, not its own box: that grew with its padding and let the
    // room grow on, past the tabs. Its scroll paddings are the top one, a sticky header's or Library's
    // taller, and the bottom one less this room, a selection's taller)
    const main = document.getElementById('main');
    const want = bottom != null && connbarSeen(cb) ? cb.offsetHeight + 8 + lift : lift > 0 ? lift + 8 : 0;
    let room = 0;
    if (want && main) {
      const cs = getComputedStyle(main);
      const was = parseFloat(root.style.getPropertyValue('--connbar-room')) || 0;
      const high = Math.min(window.innerHeight, ...bottomBars().map(topOf)) - main.getBoundingClientRect().top;
      const cap = high - (parseFloat(cs.scrollPaddingTop) || 0) - ((parseFloat(cs.scrollPaddingBottom) || 0) - was) - 48;
      room = Math.max(0, Math.min(want, cap));
    }
    if (room) root.style.setProperty('--connbar-room', `${room}px`); else root.style.removeProperty('--connbar-room');
    // A toast on screen follows the bar when it moved or grew since it was last placed (a selection's
    // bar opened, its text wrapped to "Node offline · retrying in N s"), and the mini player when it
    // grew: it stayed under them
    const barsTop = Math.round(Math.min(window.innerHeight, ...bars.map(topOf)));
    const now = `${barsTop}|` + (cb.hidden ? 'hidden' : `${cb.classList.contains('low')}|${cb.classList.contains('embed-left')}|${cb.classList.contains('short')}|${cb.style.getPropertyValue('--connbar-bottom')}|${cb.offsetHeight}|${connbarSeen(cb)}`);
    if (now === connbarWas) return;
    connbarWas = now;
    if (onConnbarPlace) onConnbarPlace();
    placeShownToast();
  };
  const placeShownToast = () => { const t = document.getElementById('toast'); if (t && t.classList.contains('show')) placeToast(t); };
  // (the mini player, the tabs and the panels change height or show and hide without a resize: the
  // first song's mini player is taller, a panel opens or is made smaller)
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => placeConnbar());
    ['.player', '#bottomnav', '#ytpanel', '#embedpanel'].forEach((q) => { const el = document.querySelector(q); if (el) ro.observe(el); }); }
  // (its fade-in begins after the 2 s wait: from then the toast and the page's foot make room;
  // placeConnbar moves a toast on screen when the bar's place changed)
  { const cb = document.getElementById('connbar');
    if (cb) cb.addEventListener('animationstart', (e) => { if (e.target !== cb) return; cb.dataset.seen = '1'; placeConnbar(); }); }
  // (Now playing opening/closing a sheet, scrolling on a short screen, or settling after its rise keeps a shown toast clear of controls)
  { const np = document.getElementById('nowplaying');
    if (np) {
      if (window.MutationObserver) new MutationObserver(placeShownToast).observe(np, { childList: true, attributes: true, attributeFilter: ['hidden'] });
      np.addEventListener('animationend', (e) => { if (e.target === np) placeShownToast(); });
      np.addEventListener('scroll', placeShownToast, { capture: true, passive: true });
    } }
  window.addEventListener('resize', placeConnbar);
  window.addEventListener('resize', placeShownToast);
  // (what brings a soft keyboard up)
  const isTextInput = (el) => {
    if (!el || !el.matches) return false;
    if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
    return el.tagName === 'INPUT' && !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/i.test(el.type || 'text');
  };
  // The soft keyboard (Android WebView, iOS): how much of the screen's bottom it covers, for the
  // phone's Now playing sheet and the toast; a field focused in the sheet scrolls into view above it.
  // On Android (adjustResize), window.innerHeight shrinks alongside visualViewport.height, so track
  // the baseline layout height while a text input is focused on phones without setting --kb.
  if (window.visualViewport) {
    const vv = window.visualViewport;
    let kbWas = 0;
    const baseByW = new Map([[window.innerWidth, window.innerHeight]]);
    const estFloor = new Map();
    let lastW = window.innerWidth;
    let kbClosedAt = 0;
    let kbBlurT = 0;
    const kbMove = () => {
      const w = window.innerWidth;
      const ih = window.innerHeight;
      const kbWasOpen = document.body.classList.contains('kb-open');
      if (Math.abs(w - lastW) > 20) {
        if (!baseByW.has(w)) {
          baseByW.set(w, kbWasOpen ? Math.max(ih, lastW) : ih);
          if (kbWasOpen && ih < lastW) estFloor.set(w, vv.height);
        }
        lastW = w;
      }
      let baseH = baseByW.get(lastW) ?? ih;
      const unzoomed = (vv.scale || 1) <= 1.05;
      const floorH = estFloor.get(lastW);
      if (ih > baseH) {
        baseH = ih; baseByW.set(lastW, ih); estFloor.delete(lastW);
      } else if (floorH !== undefined && unzoomed && Math.round(ih - vv.height) <= 80 && vv.height - floorH > 80) {
        baseH = ih; baseByW.set(lastW, ih); estFloor.delete(lastW);
      } else if (floorH !== undefined && unzoomed && vv.height < floorH) {
        estFloor.set(lastW, vv.height);
      } else if (!kbWasOpen && !isTextInput(document.activeElement) && Math.round(ih - vv.height) <= 80 && Date.now() - kbClosedAt > 600) {
        baseH = ih; baseByW.set(lastW, ih); estFloor.delete(lastW);
      }
      const h = unzoomed ? Math.max(0, Math.round(ih - vv.height - vv.offsetTop)) : 0;
      document.documentElement.style.setProperty('--kb', `${h}px`);
      // (the keyboard's height is the viewport's lost height; a pan moves offsetTop only)
      const kbH = Math.round(ih - vv.height);
      const a = document.activeElement;
      const phoneResizeKb = (document.documentElement.dataset.shell || 'desktop') === 'phone' && isTextInput(a)
        ? Math.round(baseH - vv.height) : 0;
      const kbNow = unzoomed && (kbH > 80 || phoneResizeKb > 80);
      if (kbWasOpen && !kbNow) kbClosedAt = Date.now();
      document.body.classList.toggle('kb-open', kbNow);
      if (kbWasOpen !== kbNow) window.dispatchEvent(new Event('pm:kb'));
      const effH = Math.max(kbH, phoneResizeKb);
      if (effH !== kbWas && kbNow && a && a.matches && a.matches('input, textarea, select') && a.closest('.np-bsheet, .main, .dialog')) {
        requestAnimationFrame(() => a.scrollIntoView({ block: a.closest('.np-bsheet') ? 'center' : 'nearest' }));
      }
      kbWas = effH;
      placeConnbar();
      const t = document.getElementById('toast'); if (t && t.classList.contains('show')) placeToast(t);
    };
    vv.addEventListener('resize', kbMove); vv.addEventListener('scroll', kbMove);
    window.addEventListener('resize', kbMove);
    document.addEventListener('focusin', (e) => {
      if (!isTextInput(e.target) && !document.body.classList.contains('kb-open')) return;
      clearTimeout(kbBlurT);
      requestAnimationFrame(kbMove);
    });
    document.addEventListener('focusout', () => {
      if (!document.body.classList.contains('kb-open') && !isTextInput(document.activeElement)) return;
      clearTimeout(kbBlurT);
      kbBlurT = setTimeout(kbMove, 50);
    });
  }
  document.addEventListener('focusin', (e) => {
    const a = e.target;
    if (!a || !a.matches || !a.matches('input, textarea, select')) return;
    if (a.closest('.np-bsheet') || (document.body.classList.contains('kb-open') && a.closest('.main, .dialog'))) {
      setTimeout(() => { if (document.activeElement === a) a.scrollIntoView({ block: a.closest('.np-bsheet') ? 'center' : 'nearest' }); }, 300);
    }
  });
  // The toast's element: in the page, or in the modal dialog that is open (a modal dialog and its
  // backdrop are drawn over everything else on the page, so a message raised from one was under the
  // backdrop). It comes back to the page when the dialog closes, also when the dialog is taken away
  // in the same step.
  const toastBox = document.getElementById('toast');
  const toastEl = () => {
    // (a browser that does not know :modal keeps the toast in the page, as before)
    const open = [...document.querySelectorAll('dialog[open]')].filter((d) => { try { return d.matches(':modal'); } catch { return false; } }).pop() || null;
    const host = open || document.body;
    // (closed: to the dialog still open under it, else the page)
    if (toastBox.parentElement !== host) { host.appendChild(toastBox); if (open) open.addEventListener('close', () => { if (toastBox.parentElement === open || !toastBox.isConnected) { toastEl(); placeShownToast(); } }, { once: true }); }
    return toastBox;
  };
  // `action` ({ label, run }): a button in the toast (Undo); the toast stays longer then. Returns that button
  // An error stays readable and an Undo within reach: a plain message that comes in the first 2.5 s
  // of an error or of a toast with a button waits for that time to be up, then shows (the newest
  // one if several came). Before, it took their place at once: an error was gone milliseconds
  // after it appeared when the page said something else next. One rule for every message, wherever
  // it comes from; an error, a toast with a button or a progress message ('wait': the answer to a
  // press, "Moving to …") is shown at once, as before. (toast.said counts what was said: a message
  // that would only follow up a press can tell whether something else was said meanwhile)
  const toast = (msg, kind = '', action = null) => {
    toast.said = (toast.said || 0) + 1;
    const t = toastEl();
    const until = toast.keep && t.classList.contains('show') ? toast.keep : 0;
    if (!kind && !action && performance.now() < until) {
      toast.next = msg; clearTimeout(toast.nextT);
      toast.nextT = setTimeout(() => { if (toast.next === msg) { toast.next = null; toast.keep = 0; toast(msg); } }, until - performance.now());
      return null;
    }
    toast.next = null; clearTimeout(toast.nextT);
    toast.keep = kind === 'error' || kind === 'warn' || action ? performance.now() + 2500 : 0;
    // (an error interrupts a screen reader, as the errors written into the page do; the rest wait their turn)
    t.setAttribute('role', kind === 'error' ? 'alert' : 'status'); t.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
    t.textContent = msg;
    let b = null;
    // (gone: a plain message that waited for it shows now)
    const hide = () => { t.classList.remove('show'); toast.keep = 0; toast.h = setTimeout(() => { t.textContent = ''; }, 400); const n = toast.next; if (n) { toast.next = null; clearTimeout(toast.nextT); toast(n); } };
    // (listeners, not on… properties: focusin and focusout have none; the next toast drops them)
    const unhook = () => { if (toast.ac) toast.ac.abort(); toast.ac = null; };
    if (action) { b = document.createElement('button'); b.className = 'btn sm toast-act'; b.textContent = action.label; b.onclick = () => { const had = focusLeft(); clearTimeout(toast.h); unhook(); b.remove(); hide(); Promise.resolve(action.run(had)).catch((e) => toast(e.message, 'error')); }; t.append(' ', b); }
    t.className = `toast show ${kind}`;
    placeToast(t);
    clearTimeout(toast.h);
    // (a toast with an action waits while the pointer or the focus is on it: it goes 4 s after both left)
    // (a 'wait' toast stays until the next toast replaces it: the answer's, or its error)
    const stay = kind === 'error' || kind === 'warn' ? 6000 : action ? 8000 : 3800;
    const arm = (ms) => { clearTimeout(toast.h); toast.h = setTimeout(hide, ms); };
    if (kind !== 'wait') arm(stay);
    unhook();
    if (action) {
      const ac = new AbortController(); toast.ac = ac; const on = (type, fn) => t.addEventListener(type, fn, { signal: ac.signal });
      let over = false; let focused = false; const settle = () => { if (!over && !focused) arm(4000); };
      on('mouseenter', () => { over = true; clearTimeout(toast.h); }); on('focusin', () => { focused = true; clearTimeout(toast.h); });
      on('mouseleave', () => { over = false; settle(); }); on('focusout', () => { focused = false; settle(); });
    }
    return b;
  };
  // A progress message ("Looking up…") goes as soon as its answer comes, unless another message
  // replaced it meanwhile (before, it stayed its full 3.8 s: behind the next dialog, and on the page
  // the answer opened, over the phone's soft keyboard)
  const toastDone = (msg) => {
    const t = toastBox;
    if (toast.next === msg) { toast.next = null; clearTimeout(toast.nextT); return; } // (its answer came while it still waited)
    if (!t.classList.contains('show') || t.textContent !== msg) return;
    clearTimeout(toast.h); t.classList.remove('show'); toast.keep = 0; toast.h = setTimeout(() => { t.textContent = ''; }, 400);
    const n = toast.next; if (n) { toast.next = null; clearTimeout(toast.nextT); toast(n); }
  };
  // A press whose button a redraw removed leaves the focus on the page: it goes to the toast's Undo
  // (keyboard and screen-reader users reach it there; the toast waits while it has the focus)
  const focusUndo = (b) => { const a = document.activeElement; if (b && b.isConnected && (!a || a === document.body)) b.focus(); };
  // A node without a route answers 404, or 405 when the path matches another method's route
  const noRoute = (e) => (e && (e.status === 404 || e.status === 405) ? new Error('This node doesn’t offer that yet: update it first') : e);
  // An Undo pressed says so at once (bringing back thousands of songs takes the node a moment)
  // (it stays until the answer's own toast replaces it). A node that stops answering doesn't leave it
  // up for good: the request is given up and the toast says so. (While a scan writes, the node itself
  // waits up to 10 minutes, identify.rs BUSY_PATIENCE, then answers why: the cut comes after that.)
  // The node may still bring them back: the Identify card counts what is still skipped
  const UNSKIP_MS = 11 * 60000;
  const UNSKIP_LATE = 'The node stopped answering, so the songs may not be back. Your library › Node library shows how many are still skipped.';
  const unskipSongs = (body) => {
    toast('Bringing the songs back…', 'wait');
    const ac = new AbortController(); ac.signal.why = new Error(UNSKIP_LATE);
    const cut = setTimeout(() => ac.abort(ac.signal.why), UNSKIP_MS);
    return api('POST', '/library/suggestions/unskip', body, { signal: ac.signal }).finally(() => clearTimeout(cut));
  };
  // After an Undo the review page is drawn again: the focus goes to its heading (not Skip all, which
  // an Enter meant for the Undo would press), and only when it was left on the page's body or the
  // toast: a user who moved it meanwhile keeps it where they put it
  const focusLeft = () => { const a = document.activeElement; return !a || a === document.body || !!a.closest('#toast'); };
  const focusReview = async () => {
    for (let k = 0; k < 300; k++) {
      if (state.view !== 'identify') return;
      const a = document.activeElement;
      if (a && a !== document.body && !a.closest('#toast') && !a.closest('#main')) return;
      const f = !$('#main .idloading') && $('#main .page-head h2');
      if (f) { if (a && a !== document.body && !a.closest('#toast')) return; f.tabIndex = -1; f.focus(); return; }
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  // The Undo of a skip says how many songs came back (the node's unskip can bring back earlier skips too)
  const undoLabel = (r) => (r && r.counts && r.counts.skipped > r.skipped ? `Undo (brings back all ${r.counts.skipped.toLocaleString()} skipped)` : 'Undo');
  // ---- Every click shows progress and fires once (owner, 2026-11-04) ----
  // busy(el, fn) runs fn. When fn returns a promise, el is busy until it settles: aria-busy and
  // aria-disabled at once (.is-busy; not `disabled`, so keyboard focus stays on it), a spinner
  // after 150 ms (.is-spinning), and further clicks on it are ignored. Then it is restored; a failure
  // nobody caught shows its message. A plain return value passes through (`return false` still cancels).
  // BUSY maps a control to the event that made it busy: only a busy mark made by a click drops later
  // clicks (and says aria-disabled), and the same click bubbling on to a row's own handler is not a
  // second click. A mark made without an event (a menu's action on its ⋯) only shows the progress.
  const BUSY = new WeakMap();
  let inHandler = 0; // a press's handler is running (its reads are its own, not a page's: navApiFor)
  let pressing = 0; // a press's handler that returned a promise has not settled yet
  const busy = (el, fn, ev = null) => {
    let out;
    const dialogsBefore = $$('dialog[open]'); // (open before the press: not one it opened, see the spinner below)
    inHandler++;
    try { out = fn(); } catch (e) { console.error(e); toast((e && e.message) || 'That didn’t work; try again.', 'error'); return undefined; } finally { inHandler--; }
    if (!out || typeof out.then !== 'function') return out;
    // (until it settles, a redraw it makes is the press's: usage insights count its reads; reapplying
    // the busy mark onto a redrawn control must not count later background polls as the person's)
    // (at most 10 s, or while its dialog is open: a press that never settles doesn't make every later
    // redraw and request its own, and a confirmed dialog's change still counts)
    if (!(ev && ev.type === 'redrawn')) {
      pressing++; { let left = false; const settled = () => { if (!left) { left = true; pressing--; } }; out.then(settled, settled); const cap = () => { if (left) return; if (document.querySelector('dialog[open]')) setTimeout(cap, 10000); else settled(); }; setTimeout(cap, 10000); }
    }
    const failed = (e) => { if (!e || e.name !== 'AbortError') toast((e && e.message) || 'That didn’t work; try again.', 'error'); };
    if (!el) { out.catch(failed); return out; }
    // Several actions on one control at once (the same click reaching its row's handler, or changes in a
    // row): it stays busy until the last one has settled
    let mark = BUSY.get(el);
    if (!mark) {
      mark = { ev, n: 0, was: [el.getAttribute('aria-busy'), el.getAttribute('aria-disabled')] };
      el.setAttribute('aria-busy', 'true'); if (ev) el.setAttribute('aria-disabled', 'true'); el.classList.add('is-busy');
      // (no spinner while a dialog the press opened waits for you, Add to collection… or Edit song info…
      // from a ⋯: it is waiting on your choice, not the node; it turns again if work goes on after the
      // dialog. A dialog it sits in, or one open before the press, doesn't count. Taken off the page,
      // it is no longer looked at.)
      const delay = ev && ev.type === 'redrawn' && ev.at != null ? Math.max(0, 150 - (Date.now() - ev.at)) : 150;
      const spin = () => { if (!el.isConnected) return; el.classList.toggle('is-spinning', !$$('dialog[open]').some((d) => !d.contains(el) && !dialogsBefore.includes(d))); mark.spin = setTimeout(spin, 150); };
      BUSY.set(el, mark);
      if (delay === 0) spin(); else mark.spin = setTimeout(spin, delay);
    }
    mark.n++;
    const done = () => {
      if (--mark.n > 0) return;
      clearTimeout(mark.spin); if (BUSY.get(el) === mark) BUSY.delete(el);
      el.classList.remove('is-busy', 'is-spinning');
      ['aria-busy', 'aria-disabled'].forEach((a, i) => { if (mark.was[i] == null) el.removeAttribute(a); else el.setAttribute(a, mark.was[i]); });
    };
    out.then(done, (e) => { done(); failed(e); });
    return out;
  };
  // The element that shows the progress: the handler's own control, the control clicked inside a
  // container that handles its rows' clicks, or a form's submit button.
  const BUSY_CONTROL = 'button, a[href], [role="button"], [role="menuitem"], [role="tab"], [role="option"], .chip, input[type="checkbox"], input[type="radio"], select';
  const busyTarget = (host, e) => {
    if (e && e.type === 'submit') { const f = e.target; return e.submitter || (f instanceof HTMLFormElement ? f.querySelector('button[type="submit"], button:not([type])') || f : null); }
    if (host.matches(BUSY_CONTROL)) return host;
    const t = e && e.target instanceof Element ? e.target.closest(BUSY_CONTROL) : null;
    return t && host.contains(t) ? t : null;
  };
  // An event handler run through busy(): a click or submit on a control that is still busy is dropped
  // (one request per action); a change still runs (it carries a new value). Controls meant to be pressed
  // quickly in a row (volume steps) opt out with data-repeat.
  const viaBusy = (host, fn, self, e) => {
    const t = busyTarget(host, e);
    if (!t) return fn.call(self, e);
    if (t.closest('[data-repeat]')) return busy(t, () => fn.call(self, e)); // progress only: every press runs
    const was = BUSY.get(t);
    if (was && was.ev && was.ev !== e && e.type !== 'change' && !(e && e._supersede)) { e.preventDefault(); return false; }
    return busy(t, () => fn.call(self, e), e.type === 'change' ? null : e);
  };
  // For a container that handles its controls' events (addEventListener on the container)
  const onBusy = (host, type, fn) => host.addEventListener(type, (e) => { viaBusy(host, fn, host, e); });
  // Every onclick, onsubmit and onchange handler goes through it, wherever it is assigned: the setters
  // are wrapped once here, so no handler can miss it.
  for (const prop of ['onclick', 'onsubmit', 'onchange']) {
    const d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop);
    if (!d || !d.set) continue;
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true, enumerable: d.enumerable,
      get() { const f = d.get.call(this); return (f && f.pmHandler) || f; },
      set(fn) {
        if (typeof fn !== 'function') { d.set.call(this, fn); return; }
        const host = this;
        const wrapped = function (e) { return viaBusy(host, fn, this, e); };
        wrapped.pmHandler = fn;
        d.set.call(this, wrapped);
      },
    });
  }
  const setFill = (el) => { const min = el.min === '' ? 0 : +el.min; const max = el.max === '' ? 1 : +el.max; const d = max - min || 1; el.style.setProperty('--fill', `${((el.value - min) / d) * 100}%`); };

  // Errors in people's words: what happened and what to do, in one line. The node's own wording
  // passes through; raw service answers ("…answered 403 Forbidden: …") are translated, and the raw
  // text stays on the error as `raw` (UX review: wording leaks internals).
  const SVC_WORDS = { tidal: 'TIDAL', qobuz: 'Qobuz', soundcloud: 'SoundCloud', bandcamp: 'Bandcamp', spotify: 'Spotify', deezer: 'Deezer', jamendo: 'Jamendo', subsonic: 'Subsonic', jellyfin: 'Jellyfin', plex: 'Plex', archive: 'The Internet Archive', audius: 'Audius', radio: 'The radio directory', pubky: 'Your homeserver', homeserver: 'Your homeserver', pinakes: 'Pinakes', listenbrainz: 'ListenBrainz', lastfm: 'Last.fm', youtube: 'YouTube' };
  const SVC_LEAD = { 'last.fm': 'lastfm', 'internet archive': 'archive', 'the internet archive': 'archive', 'youtube search': 'youtube', youtube: 'youtube', 'radio directory': 'radio', 'the radio directory': 'radio', 'your subsonic server': 'subsonic' };
  const NO_SVC_SETTINGS = new Set(['pubky', 'homeserver', 'pinakes', 'listenbrainz', 'lastfm', 'radio', 'archive', 'audius']);
  const isBusyError = (raw) => /answered 429|\b429\b|rate.?limit|too many|\bis busy\b/i.test(String(raw || ''));
  const humanError = (raw, path = '') => {
    const text = String(raw || '');
    // ("your homeserver: …" is the person's own; "their homeserver: …" is the one of whoever shared it)
    const own = /\b(?:your|the) (homeserver)\b/i.exec(text); const theirs = /\btheir homeserver\b/i.test(text);
    const lead = /^(last\.fm|(?:the )?internet archive|youtube(?: search)?|(?:the )?radio directory|your subsonic server|[a-z]+)(?:: |\s+(?:answered|refused|returned|timed|needs|wants|is|isn't)\b)/i.exec(text);
    const rawLead = lead ? lead[1].toLowerCase() : '';
    const leadKey = SVC_LEAD[rawLead] || (rawLead !== 'radio' && rawLead !== 'archive' && SVC_WORDS[rawLead] ? rawLead : '');
    const colon = /^([a-z]+): /i.exec(text);
    const colonKey = colon && !['radio', 'archive'].includes(colon[1].toLowerCase()) ? colon[1].toLowerCase() : '';
    const svcKey = ((/^\/sources\/([a-z]+)/.exec(path) || (leadKey && [0, leadKey]) || (colonKey && [0, colonKey]) || (!theirs && own) || [])[1] || '').toLowerCase();
    const who = SVC_WORDS[svcKey] || (svcKey ? svcKey[0].toUpperCase() + svcKey.slice(1) : theirs ? 'Their homeserver' : 'The service');
    const where = svcKey && SVC_WORDS[svcKey] && !NO_SVC_SETTINGS.has(svcKey) ? ' · Settings › Music services' : '';
    if (/deserializ|missing field|invalid type|unknown variant|at line \d+ column/i.test(text)) return "The node didn't understand that request. Reload the page and try again.";
    if (/premium/i.test(text)) return `${who} needs a Premium plan for this${where}.`;
    if (/answered 401|unauthori[sz]ed|invalid[_ ]token|token (has )?expired/i.test(text)) return `${who} wants you to sign in again${where}.`;
    if (/answered 403|forbidden/i.test(text)) return `${who} refused this request (your plan or region may not include it)${where}.`;
    if (/answered 404|not found/i.test(text) && /answered/.test(text)) return `${who} doesn't have this any more.`;
    if (/answered 429|rate.?limit|too many requests|Pubky is busy \(429\)/i.test(text)) return `${svcKey === 'pubky' || (!svcKey && /\bpubky\b/i.test(text)) ? 'Pubky' : who} is busy; try again in a minute.`;
    if (/answered 5\d\d|bad gateway|service unavailable/i.test(text)) return `${who} isn't answering right now; try again later.`;
    if (/timed? ?out|deadline/i.test(text)) return `${who} took too long to answer; try again.`;
    if (/error sending request|connection refused|dns error|could not resolve/i.test(text)) return `Couldn't reach ${who.replace(/^(The|Your|Their) /, (w) => w.toLowerCase())}; check the node's internet connection.`;
    return text;
  };
  // A change already on its way is not sent twice: the same request again (method, path and body) while
  // it is the latest one to that resource and still in flight gets its answer. Any other change to the
  // resource in between is sent, and so is a repeat after it (A, B, A sends all three, one after another).
  // Reads are left alone.
  const inFlight = new Map();
  // A listing of someone's shared playlists that may miss some (x-partial)
  const SHARED_PARTIAL = "Some of their posts couldn't be read, so this list may miss some.";
  let libWrote = () => {}; // (the search's, below: forgetLibrarySearches)
  // A tag just added is on the page from the tap on: an answer with a target's tags that was asked for before the tag
  // was saved can't know it and gets it here; one asked for after that is right as it is. (`asked`, `at`: places in one count)
  // { key: the target, label, at: saved (0: on its way), when: the time it was, off: refused, or removed since }
  const tagAdds = []; let tagClock = 0; const tagsAsked = new WeakMap();
  const tagTargetKey = (r) => ['uri', 'track_id', 'album_id', 'artist_id'].filter((k) => r[k] != null && r[k] !== '').map((k) => `${k}=${r[k]}`).join('&');
  const tagAdding = (t) => !!(t && t.add && !t.add.at);
  const withTagAdds = (ref, tags) => {
    if (!tags) return tags;
    const key = tagTargetKey(ref); const asked = tagsAsked.get(tags) || Infinity; const out = tags.filter((t) => !(t.add && t.add.off));
    for (const a of tagAdds) if (!a.off && a.key === key && (!a.at || asked < a.at) && !out.some((t) => cleanTag(t.label) === a.label)) out.push({ label: a.label, uri: a.uri || '', synced: false, add: a });
    return out;
  };
  const tagJustAdded = (label) => tagAdds.some((a) => !a.off && a.label === cleanTag(label) && (!a.at || Date.now() - a.when < 60000));
  const readTags = (p, query) => {
    const asked = ++tagClock; const ref = Object.fromEntries(new URLSearchParams(query));
    return p.then((r) => { if (!r || !Array.isArray(r.tags)) return r; tagsAsked.set(r.tags, asked); const tags = withTagAdds(ref, r.tags); tagsAsked.set(tags, asked); return { ...r, tags }; });
  };
  const watchTagWrite = (method, path, body, p) => {
    if (method === 'PUT' && path === '/tags') {
      const add = { key: tagTargetKey(body), label: cleanTag(body.label), uri: '', at: 0, when: 0, off: false };
      while (tagAdds.length > 50) tagAdds.shift();
      tagAdds.push(add);
      p.then((r) => { add.at = ++tagClock; add.when = Date.now(); if (r && r.uri) add.uri = r.uri; }, () => { add.off = true; });
    } else if (method === 'DELETE' && path.startsWith('/tags?')) {
      const label = cleanTag(new URLSearchParams(path.slice(6)).get('label'));
      p.then(() => { for (const a of tagAdds) if (a.at && a.label === label) a.off = true; }, () => {});
    } else p.then(() => { for (const a of tagAdds) if (a.at) a.off = true; }, () => {}); // (renamed, merged, undone)
  };
  const api = (method, path, body, opts = {}) => {
    // Usage insights (usage.js) count only requests a press or a page the person opened made
    if (opts.usage === undefined) opts = { ...opts, usage: inHandler > 0 || pressing > 0 || !!opts.navRead };
    if (method === 'GET') return path.startsWith('/tags?') ? readTags(apiSend(method, path, body, opts), path.slice(6)) : apiSend(method, path, body, opts);
    // A tag written anywhere: an item page's kept Pubky tags are out of date (again once it lands: an
    // answer asked for while it was on its way may not have it yet)
    const tagWrite = /^\/(?:tags(\/|$)|ai\/tags\/(apply|undo)$)/.test(path.split('?')[0]); if (tagWrite) forgetHeroPub();
    // A playlist written (made, changed, deleted) or music imported: the kept searches holding the
    // library's answers are out of date once it is answered (libWrote, forgetLibrarySearches)
    const libWrite = (/^\/playlists(\/|$)/.test(path) && !/\/play(\?|$)/.test(path)) || /\/imports?(\?|$)/.test(path) || /^\/shared\/[^/]+\/(playlists\/[^/]+\/copy|collections\/[^/]+\/duplicate)$/.test(path);
    // The body as it is now (a queued change sends what was asked, even if the object changes meanwhile)
    let sent; let snap; try { sent = body === undefined ? '' : JSON.stringify(body); snap = sent ? JSON.parse(sent) : body; } catch { return apiSend(method, path, body, opts); }
    // One line per resource (its path without the query: PUT /favourites and DELETE /favourites?… too)
    const line = path.split('?')[0]; const was = inFlight.get(line); const ask = `${method} ${path} ${sent}`;
    // opts.repeat: each one is meant (Next pressed twice skips two), so it is never shared
    if (!opts.repeat && was && was.ask === ask) return was.p;
    // After the one before it on the same line, so the node applies them, and their answers land, in the
    // order they were made (a late answer to the first Next can't undo the second)
    const send = () => apiSend(method, path, snap, opts);
    // (one cut while it waits behind another on its line stops waiting)
    const after = (p) => (opts.signal ? Promise.race([p, new Promise((_, rej) => { const fail = () => rej(opts.signal.why || new Error('aborted')); if (opts.signal.aborted) fail(); else opts.signal.addEventListener('abort', fail, { once: true }); })]) : p);
    // (`settled`: this one and every earlier one on the line are done, even one cut while it waited:
    // the next on the line still goes after the earlier ones)
    const prev = was ? was.settled : Promise.resolve();
    const entry = { ask: opts.repeat ? null : ask, p: was ? after(prev).then(send) : send() };
    if (tagWrite) watchTagWrite(method, path, snap, entry.p);
    entry.settled = prev.then(() => entry.p.catch(() => {}));
    inFlight.set(line, entry);
    // (kept on its line until it and every earlier one there have settled, even when it was cut while
    // waiting: a later one still goes after the earlier ones; a failed one isn't handed to a new ask)
    const done = () => { entry.ask = null; if (tagWrite) forgetHeroPub(); if (libWrite) libWrote(); }; entry.p.then(done, done);
    entry.settled.then(() => { if (inFlight.get(line) === entry) inFlight.delete(line); });
    return entry.p;
  };
  const apiSend = async (method, path, body, opts = {}) => {
    // A change made while the connection is down waits a few seconds for it, then is refused (nothing is sent).
    if (method !== 'GET') await whenConnected();
    // Switching a service on or off, signing in or out, or a new play order changes the ranking
    if (method !== 'GET' && path.startsWith('/me/prefs')) { state.prefsCache = null; state.prefsGen = (state.prefsGen || 0) + 1; }
    if (method !== 'GET' && /^\/(sources|play-order)\b/.test(path)) { state.svcRank = null; state.svcRankLoading = null; state.svcRankGen = (state.svcRankGen || 0) + 1; }
    let r; const sent = state.token;
    const t0 = performance.now(); const told = (status) => { if (opts.usage && window.PM_USAGE) PM_USAGE.apiDone(method, path, status, performance.now() - t0); };
    try {
      r = await fetch('/v1' + path, {
        method,
        headers: { 'content-type': 'application/json', ...(sent ? { authorization: 'Bearer ' + sent } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (e) { if (opts.signal && opts.signal.aborted) throw opts.signal.why || e; told(0); linkHint(); throw new Error("Can't reach the node."); }
    told(r.status);
    if (method === 'GET' && path === '/smart') state.smartNeedsConnect = r.headers.get('x-smart-needs-connect') === '1';
    // opts.onHeaders: a caller that reads a header of the answer (x-partial on a listing that may miss some)
    if (opts.onHeaders) opts.onHeaders(r.headers);
    // and again once the change has landed: a read that started meanwhile isn't kept either
    if (method !== 'GET' && path.startsWith('/me/prefs')) { state.prefsCache = null; state.prefsGen = (state.prefsGen || 0) + 1; }
    if (method !== 'GET' && /^\/(sources|play-order)\b/.test(path)) { state.svcRank = null; state.svcRankLoading = null; state.svcRankGen = (state.svcRankGen || 0) + 1; }
    const text = await r.text();
    let json = null;
    const htmlErr = !r.ok && /^\s*</.test(text);
    try { json = text ? JSON.parse(text) : null; } catch { json = htmlErr ? null : { error: text }; }
    // The node refused this browser's token (its own answer, not a service refusing a sign-in typed here)
    if (r.status === 401 && json && json.error === NODE_REFUSED) { sessionEnded(sent); throw new Error('Log in to use the node.'); }
    // A listener's collections are on their own homeserver: connect it (or approve it again), then the change goes
    // again (sent as it is: this one is still the change on its way, so api() would hand back this very answer)
    if (r.status === 409 && json && json.needs_connect && /^\/(?:playlists|collections|smart|tags|bookmarks|ai\/tags\/(apply|undo))\b/.test(path) && await homeserverDialog(!!json.lost)) return apiSend(method, path, body, opts);
    if (!r.ok) { const hasErr = !!(json && json.error); const raw = hasErr ? json.error : htmlErr ? `The node answered ${r.status}` : `HTTP ${r.status}`; const msg = hasErr ? humanError(raw, path) : raw; if (json && json.detail) console.warn(`${method} ${path}: ${json.detail}`); else if (raw !== msg) console.warn(`${method} ${path}: ${raw}`); const err = new Error(msg); err.raw = raw; err.status = r.status; err.body = json; const ra = r.headers.get('retry-after'); if (ra) { const secs = Number(ra); const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(ra) - Date.now(); if (Number.isFinite(ms) && ms > 0) err.retryAfterMs = Math.min(60000, Math.ceil(ms)); } throw err; }
    return json;
  };


