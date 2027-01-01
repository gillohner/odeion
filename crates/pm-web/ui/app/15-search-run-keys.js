  const search = $('#search');
  let searchTimer = null;
  // ---- one search, scoped, streamed per source (STEWARD-UX-HOME.md "Search") ----
  const searchRuns = new Map(); // `${q}|${scope}` → { q, scope, sources, answers, startedAt, firstAt, doneAt, ctrl }
  const SEARCH_TTL = 5 * 60 * 1000;
  // One run per term and scope, whatever its case; a pasted link keeps its case (ids in paths differ by it)
  const searchKey = (q, scope) => `${/^https?:\/\//i.test(q || '') ? q : (q || '').toLowerCase()}|${scope}`;
  // One search's answers as they stream in (NDJSON, one line per source; x-pm-sources names them)
  const readSearch = async (q, scope, signal, onSources, onAnswer) => {
    const r = await fetch(`/v1/search?${new URLSearchParams({ q, in: scope })}`, { headers: state.token ? { authorization: 'Bearer ' + state.token } : {}, signal });
    if (!r.ok) throw new Error('Search request failed');
    onSources((r.headers.get('x-pm-sources') || '').split(',').filter(Boolean));
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
    const accept = (line) => { if (line.trim()) onAnswer(JSON.parse(line)); };
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        accept(line);
      }
    }
    accept(buf + dec.decode());
  };
  // The library changed (a playlist edited, music imported, the node's library_changed): a kept
  // search holding its answers is stale, so the same search started again (typed, Back to it, its
  // scope pressed) asks the node again for its library answer only (a playlist's new count; the
  // services' answers stay as they were). The old results stay drawn, under the progress line, until
  // the new library answer is in, then it takes the old one's place (no empty page, Back keeps the
  // scroll); a failed ask keeps the old one. The one on screen is not asked again by its page being drawn again
  // (keepShown), and one still on its way is neither cut off nor asked again. The library changing
  // again while it is asked keeps it stale (that answer may be older than the change): on screen, it
  // is asked once more as soon as that answer is in (once: a long scan's stream of changes does not
  // keep it asking). An ask that hangs is given up after SEARCH_REFRESH_MS (the old results stay,
  // still stale). One that ended in an error is asked for its library answer only too (no automatic
  // Retry of the services; its Retry button stays, unless that answer was the one missing).
  let shownSearch = null; // (the run whose results #sresults shows, renderSearchBody)
  const forgetLibrarySearches = () => { for (const r of searchRuns.values()) if (['everywhere', 'library'].includes(r.scope) || r.sources.includes('library')) r.stale = true; };
  libWrote = forgetLibrarySearches;
  const SEARCH_REFRESH_MS = 15000;
  // (an answer the same but for the time it took)
  // Songs removed from the library this session, in order (removeFromLibrary): an answer asked before
  // a removal and landing after it drops them (refreshSearch, startSearch), unless Bring back put the
  // song back since (back: its file brought back, Node library; one whose lookup failed stays out
  // until a fresh library answer lists it. One whose lookup is still on its way when its file is
  // brought back is marked once the lookup answers: restoredPaths, the files brought back in order,
  // each removal looking only at those brought back after it, since: never an earlier Bring back)
  const removedTracks = [];
  const restoredPaths = [];
  const goneSince = (since) => removedTracks.slice(since).filter((m) => !m.back).map((m) => m.id);
  const broughtBack = (path) => { restoredPaths.push(path); for (const m of removedTracks) if (m.path && m.path === path) m.back = true; };
  // An answer without library song id: the library's copy goes; a service's copy stays, without the
  // library's id (no Remove or Edit song info on it, its page not the removed song's)
  const withoutTrack = (a, src, id) => {
    const gone = (h) => h.kind === 'song' && h.track_id != null && Number(h.track_id) === Number(id);
    if (!a || !Array.isArray(a.hits) || !a.hits.some(gone)) return a;
    // (a copy with no page: its uri's page when it names one, else no song page)
    const pageId = (h) => { if (h.page) return idOf(h.page); const k = npPageId(h.uri); return k && !k.startsWith('lib-') ? k : null; };
    return { ...a, hits: src === 'library' ? a.hits.filter((h) => !gone(h)) : a.hits.map((h) => (gone(h) ? { ...h, track_id: null, id: h.id === `lib-${id}` ? pageId(h) : h.id } : h)) };
  };
  const sameAnswer = (a, b) => !!a && !!b && JSON.stringify({ ...a, ms: 0 }) === JSON.stringify({ ...b, ms: 0 });
  const refreshSearch = (run, again) => {
    if (run.refreshing) return; // (stays stale: asked once more when that answer is in)
    run.stale = false; if (!run.sources.includes('library')) return; run.refreshing = true;
    (async () => {
      let ok = false; let same = false;
      const ctrl = new AbortController(); const cut = setTimeout(() => ctrl.abort(), SEARCH_REFRESH_MS);
      const since = removedTracks.length; // (songs removed while it is asked: its answer may be older)
      try {
        let fresh = null;
        await readSearch(run.q, 'library', ctrl.signal, () => {}, (a) => { if (a.source === 'library') fresh = a; });
        if (!fresh || fresh.status !== 'ok') throw new Error('Library answer missing');
        ok = true;
        if (searchRuns.get(searchKey(run.q, run.scope)) !== run) return; // (replaced meanwhile: Retry)
        for (const id of goneSince(since)) fresh = withoutTrack(fresh, 'library', id);
        same = sameAnswer(run.answers.library, fresh);
        run.answers = { ...run.answers, library: fresh };
        // (it was the one missing, or the stream broke after every source answered: the banner goes,
        // so the page is drawn again even when the answer is the same)
        if (run.error && run.sources.every((src) => run.answers[src])) { run.error = false; same = false; }
      } catch { run.stale = true; } finally {
        clearTimeout(cut); run.refreshing = false;
        if (ok && run.stale && !again && currentSearch(run)) refreshSearch(run, true);
        searchChanged(run, same);
      }
    })();
  };
  const startSearch = (q, scope, keepShown) => {
    const key = searchKey(q, scope);
    const old = searchRuns.get(key);
    const onScreen = keepShown && old === shownSearch && state.view === 'search' && !!$('#sresults');
    if (old && (old.pending || Date.now() - old.startedAt < SEARCH_TTL)) {
      if (!old.stale || onScreen || old.pending) return old;
      // (one that failed before the node named its sources, the node offline, has no answer to keep:
      // it is searched afresh)
      if (!old.error || old.sources.includes('library')) { refreshSearch(old); return old; }
    }
    for (const r of searchRuns.values()) if (r.pending && r !== old) { try { r.ctrl.abort(); } catch { /* */ } r.pending = false; }
    const run = { q, scope, sources: [], answers: {}, startedAt: Date.now(), firstAt: null, doneAt: null, ctrl: new AbortController(), pending: true, slow: new Set() };
    const since = removedTracks.length; // (an answer landing after a removal may be older than it)
    searchRuns.set(key, run);
    // Tag labels as you type (yours first), beside the results: STEWARD-FIX-search-tags.md
    const word = ((/(?:#|\btag:)(\S+)$/i.exec(q.trim()) || [])[1] || (/#|\btag:/i.test(q) ? '' : q.trim().replace(/\s+/g, '-'))).toLowerCase();
    if (word && word.length <= 20 && offers('tags')) api('GET', `/search/tags?prefix=${encodeURIComponent(word)}`).then((t) => { run.tags = t; searchChanged(run); }).catch(() => {});
    (async () => {
      try {
        await readSearch(q, scope, run.ctrl.signal, (srcs) => {
          run.sources = srcs;
          searchChanged(run);
          setTimeout(() => { if (!run.pending) return; for (const src of run.sources) if (!run.answers[src]) run.slow.add(src); searchChanged(run); }, 5000);
        }, (a) => {
          for (const id of goneSince(since)) a = withoutTrack(a, a.source, id);
          run.answers[a.source] = a; run.slow.delete(a.source);
          if (!run.firstAt) run.firstAt = Date.now();
          searchChanged(run);
        });
        if (run.sources.some((src) => !run.answers[src])) throw new Error('Search response incomplete');
      } catch (e) { if (e.name !== 'AbortError') run.error = true; }
      run.pending = false; run.doneAt = Date.now();
      window.pmLastSearch = { q, scope, first_ms: run.firstAt && run.firstAt - run.startedAt, all_ms: run.doneAt - run.startedAt, sources: Object.fromEntries(Object.values(run.answers).map((a) => [a.source, a.ms])) };
      searchChanged(run);
    })();
    return run;
  };
  // Retried searches have the same query and scope, but a different run. Old tag replies and
  // slow-source timers must never replace the new results or change their progress.
  const displayedSearch = () => state.view === 'search' && state.viewArg && searchRuns.get(searchKey(state.viewArg.q, state.viewArg.in || 'everywhere'));
  const currentSearch = (run) => !!run && displayedSearch() === run;
  // (same: a library answer asked again came back unchanged, so only the progress line moves)
  const searchChanged = (run, same) => {
    if (!currentSearch(run)) return;
    const prog = $('#sprog'); const total = Math.max(run.sources.length, 1); const got = Object.keys(run.answers).length;
    if (prog) { prog.hidden = !run.pending && !run.refreshing; prog.firstElementChild.style.width = `${Math.max(8, (got / total) * 100)}%`; }
    if (!same) renderSearchBody(run);
  };
  // Keyboard on the search box (TASK-pinakes-social-ux A1): ↑/↓ walk the results across the
  // groups, Enter opens the one in focus, Shift+Enter plays it; the box keeps the focus and says
  // which row is active (aria-activedescendant on the combobox, and a polite line naming it).
  // Typing drops the position; a source answering later keeps it on the same search.
  const searchKeys = {
    at: -1,
    q: null,
    // (a cover still loading, .sk-tile, is no result to move to)
    // (an empty box walks Recent, and the earlier searches over the results come first)
    items: () => recentRows() || $$('#searlier .chip, #sresults .srow, #sresults .tile:not(.sk-tile), #sresults [data-sother], #sresults .toprow'),
    reset() {
      this.at = -1; this.key = null; search.removeAttribute('aria-activedescendant');
      if (search.getAttribute('aria-controls') === 'srecent') { search.removeAttribute('aria-controls'); search.setAttribute('aria-expanded', 'false'); }
      $$('.kfocus').forEach((el) => el.classList.remove('kfocus'));
    },
    // A row by what it is (its group and its first lines), not its place: answers arriving later
    // move rows around
    keyOf: (el) => `${(el.closest('[data-skind]') || { dataset: {} }).dataset.skind || ''}|${(el.innerText || '').split('\n').filter(Boolean).slice(0, 2).join('|')}`,
    // After a re-render: the same search keeps the same row wherever it went; when it is gone the
    // highlight goes too (and says so), so Enter never opens a row nobody announced
    keep(q) {
      if (q !== this.q || this.at < 0) { this.q = q; this.at = -1; this.key = null; search.removeAttribute('aria-activedescendant'); return; }
      const items = this.items(); const k = items.findIndex((el) => this.keyOf(el) === this.key);
      if (k < 0) { this.at = -1; this.key = null; search.removeAttribute('aria-activedescendant'); const said = $('#sresults-said'); if (said) said.textContent = 'The results changed'; return; }
      this.at = k; this.show(false);
    },
    show(scroll) {
      const items = this.items(); const el = items[this.at]; if (!el) return;
      items.forEach((x) => x.classList.remove('kfocus'));
      el.classList.add('kfocus');
      if (!el.id) el.id = `sres-${this.at}`;
      if (el.closest('#srecent')) { search.setAttribute('aria-controls', 'srecent'); search.setAttribute('aria-expanded', 'true'); } // (until reset)
      search.setAttribute('aria-activedescendant', el.id);
      if (scroll) el.scrollIntoView({ block: 'nearest' });
    },
    move(d) {
      const items = this.items(); if (!items.length) return;
      this.at = this.at < 0 && d < 0 ? items.length - 1 : Math.max(0, Math.min(items.length - 1, this.at + d));
      this.key = this.keyOf(items[this.at]);
      this.show(true);
      const said = $('#sresults-said') || $('[data-ssaid]'); if (said) said.textContent = `${(items[this.at].innerText || '').split('\n').filter(Boolean).slice(0, 2).join(', ')} (${this.at + 1} of ${items.length})`;
    },
    // Shift+Enter plays; a row with nothing to play (a person, a post) opens instead
    act(play) {
      const el = this.items()[this.at]; if (!el) return;
      const playBtn = play && $('[data-splay], [data-tileplay], [data-splaytop]', el);
      (playBtn || $('.name .lnk, [data-sopen]', el) || el).click();
    },
  };
  search.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' && recentPop.hidden) { recentWant = true; recentSync(); } // (closed with Escape: open again)
    if (state.view !== 'search' && recentPop.hidden) return;
    const at = e.key === 'Delete' && searchKeys.items()[searchKeys.at];
    if (at && at.matches('[data-recent], [data-earlier]')) { e.preventDefault(); recentRemove(at.pmRecent || at.closest('#recentpop, #srecent').pmList[Number(at.dataset.recent)]); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); searchKeys.move(e.key === 'ArrowDown' ? 1 : -1); }
    else if (e.key === 'Enter' && searchKeys.at >= 0) { e.preventDefault(); e.stopImmediatePropagation(); clearTimeout(searchTimer); searchKeys.act(e.shiftKey); }
  }, true);
  search.addEventListener('blur', (e) => { if (searchKeys.at >= 0 && (e.relatedTarget || document.hasFocus())) searchKeys.reset(); });
  const isLink = (q) => /^https?:\/\/\S+$/i.test(q);
  const linkKind = (u) => { const k = discoverLinkKind(u); if (k !== 'other') return k === 'track' ? 'song' : k; return (/\/(artist|artists)\//.test(u) ? 'artist' : /\/(album|albums|release|release-group)\//.test(u) ? 'album' : 'song'); };
  // Leaving Search (Escape, or the box emptied): back to the page it was opened from, scrolled where it
  // was (Search's entry was pushed from there), else Home, as before: Search opened by a link or a
  // reload, from another search (a menu's Search “…”: Back would refill the box), with a menu open
  // over it (Back would only close the menu), and Escape on the phone's Search tab. (one Back per Search
  // entry: a second Escape before it lands goes nowhere) On a phone, emptying the box stays on the Search
  // tab, on its empty page (as the tab opens), to type again: Home is another tab no one picked.
  let searchLeft = null;
  // (over: from a post's Back onto the search under it, still drawn as the post's page)
  const leaveSearch = (over) => {
    if (state.view !== 'search' && !over) return;
    const cur = history.state;
    if (cur && cur === searchLeft) return;
    const from = cur && typeof cur.fromPath === 'string' ? cur.fromPath.split('?')[0] : '';
    if (from && from !== '/search' && navDepth > 0 && cur.v === 'search' && !cur.transient && shellMode() !== 'phone') {
      searchLeft = cur; overBack = null; overUndo = null; history.back();
      // (over a post's page still drawn as its loading skeleton: that Back not landed in 1.5 s, the page
      // Search was opened from is drawn in this entry, never the skeleton left)
      if (over) { const drawn = state.viewArg; setTimeout(() => { if (state.view !== 'shared' || state.viewArg !== drawn || history.state !== cur) return; searchLeft = null; try { history.replaceState(cur, '', cur.fromPath); } catch { /* sandboxed */ } const r = routeFromPath() || { v: 'home' }; setView(r.v, r.arg, 'replace'); if (popWho && !overBack) overBack = { at: Date.now(), done: true, left: { depth: cur.depth || 0, v: r.v } }; }, 1500); }
    }
    else setView('home');
  };
  // "<user>/<id>" of posts the node read as no playlist (422), when: 10 minutes, then asked again
  // (a node updated meanwhile may read that form)
  const notPlaylists = new Map(); const NOT_PL_MS = 600000;
  const notPlaylist = (key) => Date.now() - (notPlaylists.get(key) ?? -Infinity) < NOT_PL_MS;
  const noPlaylist = (ref) => { notPlaylists.set(`${ref.user}/${ref.id}`, Date.now()); };
  // The services a search can go to, as the source chips show them: switched on, searching, set up
  const searchServices = () => (state.sources || []).filter((x) => x.enabled !== false && (!x.features || x.features.includes('search')) && !/^not configured/.test(x.status) && x.status !== 'needs_config' && x.status !== 'browser');
  // A source a search can't go to here: Library or Pubky where not offered; in the app with no node,
  // a service not among its chips. Until its sources are read (or when that read fails), one that
  // isn't among the services the app always offers (TIDAL, Qobuz, Audius, Internet Archive, Subsonic, Jellyfin, Plex, Podcasts, Internet radio; Jamendo only when offered, YouTube off by default and absent on Play Store builds)
  const PHONE_SERVICES = ['tidal', 'qobuz', 'audius', 'archive', 'subsonic', 'jellyfin', 'plex', 'podcasts', 'radio'];
  const notSearchedHere = (scope) => (['library', 'pubky'].includes(scope) ? !offers(scope) : phoneMode() && scope !== 'everywhere' && (state.sources ? !searchServices().some((x) => x.id === scope) : !PHONE_SERVICES.includes(scope)));
  // One table for Pubky person and shared-collection links pasted into Search. A link with words after
  // it is a search, no link: no address has a space in it.
  const PUBKY_LINKS = [
    ['person', (q) => {
      const m = /^(?:https?:\/\/(?:www\.)?pubky\.app\/profile\/([a-z0-9]{52})(?:[/?#]|$)|(?:pk:|pubky:\/\/|pubky)?([a-z0-9]{52})(?:[?#]|\/(?:[?#]|$)|$))/i.exec(q);
      return m && keyFrom(m[1] || m[2]);
    }],
    ['shared', (q) => sharedCollectionRef(q)],
  ];
  const pubkySearchLink = (q) => {
    if (/\s/.test(q)) return null;
    for (const [kind, parse] of PUBKY_LINKS) { const v = parse(q); if (v) return { kind, v }; }
    return null;
  };
  // (meant: Enter, or an earlier search picked; only then is it kept in Recent. searchTyped: the words as typed so far)
  let searchTyped = null;
  const runSearch = async (how, savedScope, meant) => {
    // (a post's Back to the search under it not landed yet: the box's text then decides, there, overDecide)
    if (searchOver && state.view === 'shared') return;
    const q = search.value.trim();
    if (!q) { if (shellMode() !== 'phone') leaveSearch(); else if (state.view === 'search' && state.viewArg && state.viewArg.q) setView('search'); return; }
    const pubLink = pubkySearchLink(q);
    // A pasted Pubky profile link or key (with or without `pk:`, `pubky://`, or `pubky`) opens that person
    const pk = pubLink && pubLink.kind === 'person' ? pubLink.v : null;
    if (pk && (offers('pubky') || phoneMode())) { setView('person', pk, how === 'replace' ? 'replace' : 'push'); return; }
    let scope = savedScope || (state.viewArg && state.view === 'search' && state.viewArg.in) || state.searchScope || 'everywhere';
    // A new search (typed, or a menu's Search "…") in the app with no node isn't kept in a Library or
    // Pubky it can't search (a link's in=pubky, in=library before the phone has songs): it searches
    // Everywhere. One a search went to (the phone's own songs, as Library) stays; a link, Back or a
    // reload keeps its in=. So for a service it doesn't search (a link's in=youtube)
    if (!savedScope && notSearchedHere(scope) && ![...searchRuns.values()].some((r) => r.sources.includes(scope))) scope = 'everywhere';
    // A pasted playlist link (what a playlist's Copy link gives: pubky://<key>/pub/social/v1/posts/<id>,
    // or a pubky.app/post/<key>/<id> link) opens that playlist, as the Collections page's shared-link
    // box does. (q, in: a post that is no playlist, a comment or an ordinary post, is searched as text
    // instead, on the shared page; one known to be none is searched at once, notPlaylists. A reload of
    // its search takes its entry)
    const post = pubLink && pubLink.kind === 'shared' ? pubLink.v : null;
    if (post && canOpenShared()) {
      if (!notPlaylist(`${post.user}/${post.id}`)) { setView('shared', { user: post.user, id: post.id, q, in: scope, ...(how === 'pop' || how === 'replace' ? { here: 1 } : {}) }, how === 'pop' || how === 'replace' ? 'replace' : 'push'); return; }
    } else if (!pk && isLink(q)) {
      // A pasted link skips searching: its item page (by-uri, then resolve; "Reading this link…"), or its site on a phone
      // without a node that has no page for it (Spotify, YouTube, Deezer, an album or artist of MusicBrainz, any other site).
      if (phoneWebOnly(q, { keepTracks: offers('songs') || offers('library') })) {
        if (!how) { openWebOrTell(q); search.value = (state.view === 'search' && state.viewArg && state.viewArg.q) || ''; return; }
        if (how === 'input') return;
        setView('search', undefined, how); return; // (a reload or Back: the link stays in the field, Enter opens it)
      } else { setView('item', { kind: linkKind(q), id: idOf(q) }, how === 'replace' ? 'replace' : 'push'); return; }
    }
    if (meant) keepSearched(q, scope);
    searchTyped = how === 'input' ? q : null;
    startSearch(q, scope);
    setView('search', { q, in: scope }, how === 'pop' || how === 'replace' ? how : 'push');
  };
  search.addEventListener('input', () => { searchKeys.reset(); clearTimeout(searchTimer); searchTimer = setTimeout(() => runSearch('input'), 250); });
  search.addEventListener('keydown', (e) => { if (e.isComposing || e.keyCode === 229) return; if (e.key === 'Enter') { clearTimeout(searchTimer); runSearch(undefined, undefined, true); } if (e.key === 'Escape') { clearTimeout(searchTimer); searchKeys.reset(); search.value = ''; search.blur(); if (searchOver) searchOver.escaped = true; leaveSearch(); } });

  // Whether the focused element got its focus from a click on it (not from the keyboard or the page)
  let pointerDown = { at: 0, target: null }, focusByPointer = false;
  // (and whether the last thing used was a key, not a mouse or a finger: a ⋯ menu then takes the focus)
  let keyedLast = false;
  document.addEventListener('pointerdown', (e) => { pointerDown = { at: performance.now(), target: e.target }; keyedLast = false; }, true);
  // (pressing any key forgets the last click, except Shift, Ctrl, Alt or Cmd, held while clicking: press a
  // chip, Tab away and Shift+Tab back within the second, and the chip came back as if clicked, so it
  // stayed where it was. Nor do Caps Lock, Num Lock, Fn and the other modifier and lock keys, or a key
  // the browser can't name: one arriving while a finger still pressed a chip had it centred as if
  // reached by the keyboard. Nor do they count as the keyboard used last: one pressed while a finger is
  // down on a ⋯ had its menu take the focus as if opened by a key)
  const notAKey = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'OS', 'Super', 'Hyper', 'Fn', 'FnLock', 'CapsLock', 'NumLock', 'ScrollLock', 'Symbol', 'SymbolLock', 'Unidentified']);
  document.addEventListener('keydown', (e) => { if (!notAKey.has(e.key)) { keyedLast = true; pointerDown = { at: 0, target: null }; } }, true);
  document.addEventListener('focusin', (e) => { const t = pointerDown.target; focusByPointer = !!t && performance.now() - pointerDown.at < 1000 && (e.target === t || (e.target.contains && e.target.contains(t))); }, true);
  // A song row's artist line cut with "…" (its artists, and under 900 px its album): the browser leaves a
  // focused link where it is once ~32 px of it shows, so a second artist took focus with most of its
  // name under the "…"; where it did scroll the line, the "…" stayed put and the line drew blank.
  // Reached from the keyboard, the line now moves just enough to show the link (its start, if it is
  // wider than the line), is cut without "…" while moved (.slid), and goes back when focus leaves it.
  const cutLineOf = (el) => (el && el.closest ? el.closest('#main .track .by') : null);
  document.addEventListener('focusin', (e) => {
    const a = e.target; if (focusByPointer || !a.matches || !a.matches('a[href], button')) return;
    const line = cutLineOf(a); if (!line || line.scrollWidth <= line.clientWidth) return;
    // The link goes inside the line's padding (at least 4 px: room for its focus ring)
    const cs = getComputedStyle(line), b = line.getBoundingClientRect(), r = a.getBoundingClientRect();
    const inset = (side) => Math.max(4, parseFloat(cs['padding' + side]) || 0);
    const lo = b.left + line.clientLeft + inset('Left'), hi = b.left + line.clientLeft + line.clientWidth - inset('Right');
    if (r.left < lo || r.width > hi - lo) line.scrollLeft += r.left - lo;
    else if (r.right > hi) line.scrollLeft += r.right - hi;
    line.classList.toggle('slid', line.scrollLeft > 0);
  });
  // A row of covers that scrolls sideways (a phone's Search: Artists, Albums): the browser leaves a
  // focused cover where it is once part of it shows, so every other Tab left it cut at the row's edge.
  // Reached from the keyboard, the row moves just enough to show it whole (inside the row's padding,
  // with its focus ring)
  document.addEventListener('focusin', (e) => {
    const a = e.target; if (focusByPointer || !a.matches || !a.matches('.tile')) return;
    const row = a.parentElement; if (!row || row.scrollWidth <= row.clientWidth) return;
    const cs = getComputedStyle(row), b = row.getBoundingClientRect(), r = a.getBoundingClientRect();
    const lo = b.left + row.clientLeft + (parseFloat(cs.paddingLeft) || 0), hi = b.left + row.clientLeft + row.clientWidth - (parseFloat(cs.paddingRight) || 0);
    if (r.left < lo) row.scrollLeft += r.left - lo;
    else if (r.right > hi) row.scrollLeft += r.right - hi;
  });
  // The Library chips and Albums' Quality chips on a phone or tablet: the browser's own move to a
  // focused chip, then the row's snapping, left every other Tab or Shift+Tab chip part way off the
  // row or under its fade. Reached from the keyboard, a chip not clear of the fades is centred
  // (where a phone's row snaps to anyway); at an end of the row that end has no fade.
  // Albums' and Artists' A–Z row (it scrolls under 720 px) left a letter under a fade or cut at the
  // row's edge the same way: it doesn't snap, so a letter moves only just clear of the fade.
  document.addEventListener('focusin', (e) => {
    const a = e.target; if (focusByPointer || !a.matches || !a.matches('.chip, .az')) return;
    const row = a.parentElement; if (!row || !row.matches(a.matches('.az') ? '.azbar' : '.libnav, .qualchips') || row.scrollWidth <= row.clientWidth) return;
    // (the fades go by where the row is now: their classes follow a scroll a frame later, so the
    // second of two focus moves in one frame, a held Tab, saw the fades from before the first)
    const b = row.getBoundingClientRect(), r = a.getBoundingClientRect();
    const moreLeft = row.scrollLeft > 1, moreRight = row.scrollLeft + row.clientWidth < row.scrollWidth - 1;
    const lo = b.left + (moreLeft ? 28 : 0), hi = b.right - (moreRight ? 28 : 0);
    if (r.left >= lo && r.right <= hi) return;
    if (!row.matches('.azbar')) row.scrollLeft += (r.left + r.right - b.left - b.right) / 2;
    // (the fade's 28 px stay in place once the row moves: only the row's very end has none)
    else row.scrollLeft += r.left < lo ? r.left - b.left - 28 : r.right - b.right + 28;
  });
  document.addEventListener('focusout', (e) => {
    const line = cutLineOf(e.target);
    if (line && !(e.relatedTarget && line.contains(e.relatedTarget))) { line.scrollLeft = 0; line.classList.remove('slid'); }
  });
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    // A field you type in keeps every key. A slider, switch or tick box takes no typed characters, so
    // there /, N and ? are still Search, Now playing and Help (the volume popover opens with the focus
    // on its slider: they did nothing there). Space and the arrows stay the control's own
    const noText = e.target.tagName === 'INPUT' && ['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'file', 'image'].includes(e.target.type);
    const typing = (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName) || e.target.isContentEditable) && !(noText && (e.key === '/' || e.key === '?' || e.key.toLowerCase() === 'n'));
    // Escape closes what is on top: a panel or menu, else the phone's sheet, else Now playing
    if (escKey(e)) {
      if (document.querySelector('dialog[open]')) return; // (it closes itself, and only itself)
      if (e.isTrusted && window.PM_USAGE) PM_USAGE.shortcut('escape');
      const pops = !qPanel.hidden || !$('#zonepop').hidden || !menuEl.hidden || !volPop().hidden || !jobPop().hidden;
      if (pops) { closePop(); closeMenu(); closeQPanel(); closeVolPop(); closeJobPop(); return; }
      if (npSheetTr.open()) { closeNpSheet(); return; }
      if (!overlay.hidden) toggleNowPlaying();
      return;
    }
    if (typing) return;
    // A clickable row (a div) is a button for the keyboard: Enter or Space opens it. (Space held with
    // Alt, Ctrl or Cmd is the system's: the window menu, the input language, Spotlight)
    const row = e.target.closest && e.target.closest('.clickable[tabindex], a.lnk[role="button"][tabindex]');
    if (row && e.target === row && (e.key === 'Enter' || e.code === 'Space')) {
      if (e.code === 'Space' && (e.altKey || e.ctrlKey || e.metaKey)) return;
      if (e.key === 'Enter' || !(focusByPointer && document.activeElement === row)) { e.preventDefault(); if (!e.repeat) row.click(); return; }
    }
    if (e.target.closest && e.target.closest('.tile[tabindex]') && e.code === 'Space' && (e.altKey || e.ctrlKey || e.metaKey)) return;
    // A control reached with the keyboard (or focused by the page) owns Space: it presses it. The one
    // a click left focused doesn't (Space would press it again): Space plays or pauses there. Arrows
    // belong only to controls that move with them (tabs, menu items, sliders). Search, Help and Now
    // playing stay available everywhere.
    const onControl = e.target.closest('button, a, summary, .clickable[tabindex], [role="button"], [role="tab"], [role="menuitem"], [role="slider"]');
    if (e.code === 'Space' && onControl && !(focusByPointer && document.activeElement === e.target)) return;
    if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && e.target.closest('[role="tab"], [role="menuitem"], [role="slider"]')) return;
    // Space, the arrows and N are shortcuts on their own: held with Alt, Ctrl or Cmd they are the
    // browser's or the system's (Alt+← and Alt+→ are Back and Forward, Cmd+← too on a Mac), so they
    // play, pause and skip nothing. (/ and ? go by the character typed: some keyboards need AltGr
    // or Option for them). A control still left focused by a click doesn't take that Space as a
    // press either (the browser would press it again on keyup)
    if ((e.altKey || e.ctrlKey || e.metaKey) && (e.code === 'Space' || e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key.toLowerCase() === 'n')) {
      if (e.code === 'Space' && onControl) e.preventDefault();
      return;
    }
    // A dialog on top has the keyboard: Space, the arrows, N, / and ? are the player's and the
    // page's, and behind "Add music" or "Delete this…?" they went to another song, opened Now
    // playing under the dialog, or put a second dialog over the first. (Its own keys are the
    // browser's: Tab, Space and Enter on its buttons, Escape)
    if (document.querySelector('dialog[open]')) return;
    { const sc = e.key === '/' ? 'search' : e.code === 'Space' ? 'toggle' : e.key === 'ArrowRight' ? 'next' : e.key === 'ArrowLeft' ? 'prev' : e.key.toLowerCase() === 'n' ? 'now_playing' : e.key === '?' ? 'help' : null; if (sc && e.isTrusted && window.PM_USAGE) PM_USAGE.shortcut(sc); }
    // An open ⋯ menu, zone picker, Sound panel, volume or copy's popup closes before Search, Now playing
    // or Help: it stayed open (with its grey scrim) over or behind them.
    // (Now playing and Help take over its history entry, so Back then closes them; Search has none. So
    // over Now playing, Help is a layer of its own: Back closes Help, and Now playing stays)
    if (e.key === '/' || e.key === '?' || e.key.toLowerCase() === 'n') { const keep = e.key !== '/'; closeMenu(keep); closePop(keep); closeQPanel(keep); closeVolPop(keep); closeJobPop(keep); }
    // (the search field is under an open Now playing, out of reach there: it closes first)
    if (e.key === '/') { e.preventDefault(); if (!overlay.hidden) toggleNowPlaying(false); search.focus(); search.select(); return; }
    // (Space is a press of its own: it spins no Play clicked just before)
    if (e.code === 'Space') { e.preventDefault(); state.startAnchor = null; transport({ action: 'toggle' }); }
    if (e.key === 'ArrowRight') transport({ action: 'next' });
    if (e.key === 'ArrowLeft') transport({ action: 'previous' });
    if (e.key.toLowerCase() === 'n') toggleNowPlaying();
    // (over Now playing it has its own history entry: Back closes it and Now playing stays)
    if (e.key === '?') { e.preventDefault(); choiceDialog({ title: 'Keyboard shortcuts', text: '/  search  ·  Space  play or pause  ·  ←  →  previous or next  ·  N  now playing  ·  Esc  close  ·  ?  this list', choices: [], layer: !overlay.hidden && transients.every((t) => t === npTr || !t.open()) }); }
  });

