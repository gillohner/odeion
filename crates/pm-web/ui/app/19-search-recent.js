  // ---- Search remembers (docs/APP-DATA.md "This device") ----------------------
  // "Recent": what the person opened or played from a search, and the searches they ran, newest first. In
  // the empty Search page, in a list under the empty search box on any other page, and while typing the
  // earlier searches that match, first on the page. Kept in this browser only, one list per person
  // (pm.searches.<person>, as pm.svclib's answers): no request carries it. It goes at log out
  // (forgetAccount), and when somebody else logs in here (recentOthersGo).
  const RECENT_KEY = 'pm.searches.';
  // Switched off in Settings: this browser's choice, like its theme, so it stays off after a log out
  const RECENT_OFF = 'pm.searchesOff';
  const RECENT_MAX = 10;
  // Whose list it is; null while that isn't known (nothing is read, kept or removed then). A node has one
  // owner: their key can come and go (not linked to Pubky yet, or out of reach at a start), their list stays
  const recentWho = () => {
    const me = state.me; if (!me || accountForgotten || signedOut() || isOffline()) return null;
    if (!phoneMode() && !isListener()) return 'owner';
    return bareKey(String(me.key || (me.pubky && (me.pubky.key || me.pubky.public_key)) || me.pubky || '')) || null;
  };
  // (a browser that keeps nothing for the page remembers nothing, without a word)
  const recentCan = () => { try { localStorage.setItem('pm.searchesTry', '1'); localStorage.removeItem('pm.searchesTry'); return true; } catch { return false; } };
  const recentOff = () => { try { return localStorage.getItem(RECENT_OFF) === '1'; } catch { return true; } };
  const recentRead = () => {
    const who = recentWho(); if (!who || recentOff()) return [];
    try { const v = JSON.parse(localStorage.getItem(RECENT_KEY + who) || '[]'); return (Array.isArray(v) ? v : []).filter((e) => e && e.k && typeof e.t === 'string').slice(0, RECENT_MAX); } catch { return []; }
  };
  const recentWrite = (list) => {
    const who = recentWho(); if (!who || recentOff()) return;
    try { if (list.length) localStorage.setItem(RECENT_KEY + who, JSON.stringify(list.slice(0, RECENT_MAX))); else localStorage.removeItem(RECENT_KEY + who); } catch { /* no storage, or full */ }
  };
  // Somebody logged in here: other people's lists, left by a browser closed without a log out, go. Not from a
  // tab whose own log in is no longer the browser's (another one logged in since: theirs is the list that stays)
  const recentOthersGo = () => {
    const who = recentWho(); if (!who || (initReadLS('pm.token') || '') !== (state.token || '')) return;
    try { Object.keys(localStorage).filter((k) => k.startsWith(RECENT_KEY) && k !== RECENT_KEY + who).forEach((k) => localStorage.removeItem(k)); } catch { /* no storage */ }
  };
  // Never kept: an address, a Pubky key, an invite or a one-time code, a token. Rather one search too
  // many left out than one of these written down
  const recentSecret = (q) => q.length > 120
    || /:\/\/|(?:^|\s)www\.|[\w-]\.[a-z]{2,}[/?#]\S/i.test(q)
    || /(?:^|\s)(?:pk|pubky|pubkyauth|pubkyring|nostr|spotify|lightning|bitcoin|mailto|magnet|data):\S/i.test(q)
    || /[a-z0-9]{52}/i.test(q)
    || /\b(?:token|code|key|secret|password|pin|auth|sig|invite)\s*[=:]/i.test(q)
    || /(?:^|\s)#?\d{6,}(?=\s|$)/.test(q)
    || (q.match(/\b[a-z0-9]{4}(?:-[a-z0-9]{4})+\b/gi) || []).some((w) => w === w.toUpperCase() ? /[A-Z]/.test(w) && (/\d/.test(w) || w.length > 9) : /\d/.test(w) && w.length > 9)
    || q.split(/[^a-z0-9_]+/i).some((w) => /\d/.test(w) && /[a-z]/i.test(w) && (w.length >= 16 || (w.length >= 10 && /[a-z]/.test(w) && /[A-Z]/.test(w))));
  // (an address a result names, with a token or a signature in it)
  const recentSecretUrl = (u) => {
    if (!u) return false;
    try { const x = new URL(String(u), location.origin); return !!(x.username || x.password) || (x.pathname + x.search + x.hash).split(/[?&#;]/).filter((p) => p.includes('=')).map((p) => decodeURIComponent(p.split('=')[0])).some((k) => /token|key|secret|auth|sig|code|pass|jwt|session|credential|hmac|ticket|^[tspu]$/i.test(k)); } catch { return true; }
  };
  const recentFold = (x) => String(x || '').trim().toLowerCase();
  // The same entry: the same page, or for music the same words (your library's copy and a service's read alike)
  const recentSame = (a, b) => a.k === b.k && (a.k === 'q' ? searchKey(a.t, a.in) === searchKey(b.t, b.in)
    : JSON.stringify([a.v, a.a]) === JSON.stringify([b.v, b.a]) || (['song', 'album', 'artist'].includes(a.k) && recentFold(a.t) === recentFold(b.t) && (a.k === 'artist' || recentFold(a.s) === recentFold(b.s))));
  // (at: when, so an Undo finds the place again)
  const recentKeep = (e) => { if (!e) return; const was = recentRead(); recentWrite([{ ...e, at: Math.max(Date.now(), ((was[0] && was[0].at) || 0) + 1) }, ...was.filter((x) => !recentSame(x, e))]); };
  const keepSearched = (q, scope) => { if (!recentSecret(q)) recentKeep({ k: 'q', t: q, in: scope }); };
  // A result opened or played: its name, its cover and the page it opens here (v, a: setView's). One that
  // opens on another site (a post, a web page) has no page here and isn't kept
  const recentOf = (kind, h) => {
    if (!h || !h.title) return null;
    let v = 'item'; let a = null;
    if (['song', 'album', 'artist'].includes(kind)) {
      const si = sourceItemOf(h); const id = h.id != null ? h.id : kind === 'song' && h.track_id != null ? `lib-${h.track_id}` : null;
      if (si) { v = 'source-item'; a = si; } else if (id != null && !recentSecretUrl(uriOf(kind, String(id)))) a = { kind, id };
    } else if (kind === 'person') { v = 'person'; a = h.id; }
    else if (kind === 'tag') { v = 'tag'; a = h.title; }
    else if (kind === 'podcast' && !podOff() && ((h.sources || []).includes('podcasts') || h.feed_url || String(h.id || '').startsWith('feed:')) && !recentSecretUrl(h.feed_url)) { v = 'podcast'; a = { id: h.id, ...(h.feed_url ? { feed: h.feed_url } : {}) }; }
    else if (kind === 'playlist' && h.sources.includes('library')) { v = 'playlist'; a = h.id; }
    else if (kind === 'playlist') { v = 'shared'; a = sharedOf(h); }
    if (a == null) return null;
    const image = nodeRel(h.image); const t = String(h.title).slice(0, 200);
    return { k: kind, t, v, a, ...(h.subtitle && ['song', 'album'].includes(kind) ? { s: String(h.subtitle).slice(0, 200) } : {}), ...(image && image.length < 500 && !/^data:/.test(image) && !recentSecretUrl(image) ? { i: image } : {}), ...(kind === 'song' && h.track_id != null ? { lib: 1 } : {}) };
  };
  const keepResult = (kind, h) => recentKeep(recentOf(kind, h));
  // Every link, tile and Play of the results (a song's row and the Top result's card say so themselves,
  // renderSearchBody: a click there can also end a text selection). At the window, before the page opens
  window.addEventListener('click', (e) => {
    const was = state.view === 'search' && shownSearch && shownSearch.lastShown; if (!was || !(e.target instanceof Element)) return;
    const el = e.target.closest('#sresults :is([data-ssong], [data-salbum], [data-artist-credit], [data-stag], [data-sother], [data-splaytop], [data-tile])');
    if (!el || el.closest('.selecting')) return;
    const d = el.dataset; const song = was.songs[Number(d.ssong ?? d.salbum)];
    if (d.ssong != null) keepResult('song', song);
    else if (d.salbum != null) { if (song && song.album_id != null) keepResult('album', { id: song.album_id, title: song.album, subtitle: song.subtitle, image: song.image }); }
    else if (d.artistCredit != null) { if (d.creditId) keepResult('artist', { id: d.creditId, title: d.artistCredit }); }
    else if (d.stag != null) keepResult('tag', { title: d.stag });
    else if (d.sother != null) { const [k, n] = d.sother.split(':'); keepResult(k, was.byKind[k][Number(n)]); }
    else if (d.splaytop != null) keepResult(was.top && was.top.kind, was.top);
    else if (d.tile != null) { const k = el.closest('[data-skind]')?.dataset.skind; keepResult(k, (was.shown[k] || [])[Number(d.tile)]); }
  }, true);

  // ---- drawn ----
  const recentIn = (e) => (e.in && e.in !== 'everywhere' ? srcName(e.in) : '');
  const recentSub = (e) => (e.k === 'q' ? (recentIn(e) ? `in ${recentIn(e)}` : '') : e.k === 'song' ? ['Song', e.s].filter(Boolean).join(' · ') : { album: 'Album', artist: 'Artist', playlist: 'Collection', person: 'Person', podcast: 'Podcast', tag: 'Tag' }[e.k] || '');
  const recentName = (e) => (e.k === 'q' ? `Search “${e.t}”${recentSub(e) ? ` ${recentSub(e)}` : ''}` : [e.t, recentSub(e)].filter(Boolean).join(', '));
  const recentRow = (e, k) => {
    const name = esc(recentName(e)); const sub = recentSub(e);
    const lead = e.k === 'q' || e.k === 'tag' ? `<span class="recent-ic">${icon(e.k === 'q' ? 'search' : 'tag')}</span>` : mosaic([e.i], e.t, `pl-thumb${e.k === 'artist' || e.k === 'person' ? ' round' : ''}`);
    return `<div class="list-row clickable" data-recent="${k}" tabindex="0" role="button" aria-label="${name}">${lead}<div class="grow"><div class="name">${esc(e.t)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}</div><button class="icon-btn" type="button" data-recentx="${k}" title="Remove from Recent" aria-label="Remove ${name} from Recent">${icon('close')}</button></div>`;
  };
  // (the list a box shows is kept on it: a row is found by what it was drawn from, and the same list isn't
  // drawn again under the pointer)
  const recentFill = (box) => {
    const list = recentRead(); const sig = JSON.stringify(list);
    if (box.pmSig === sig) return list.length;
    box.pmSig = sig; box.pmList = list;
    box.innerHTML = list.length ? `<section class="section recent"><div class="section-head"><h3>Recent</h3><button class="btn ghost sm" type="button" data-recentclear>Clear all</button></div><div class="list compact">${list.map(recentRow).join('')}</div></section><div class="sr-only" data-ssaid aria-live="polite"></div>` : '';
    return list.length;
  };
  const recentPop = $('#recentpop');
  // Wanted from the moment the box is focused, pressed or emptied until something is opened from it
  let recentWant = false;
  const recentEmptyPage = () => state.view === 'search' && !(state.viewArg && state.viewArg.q);
  // The list under the search box: there while the box is empty and has the focus (or the list has). The
  // Search page shows it in the page instead
  const recentSync = () => {
    const a = document.activeElement; const at = `${state.view}|${JSON.stringify(state.viewArg ?? null)}`;
    if (!recentPop.hidden && recentPop.pmAt !== at) recentWant = false; // (Back to another page with the box still focused)
    const on = recentWant && !search.value.trim() && (a === search || recentPop.contains(a)) && state.view !== 'search' && overlay.hidden && recentFill(recentPop) > 0;
    if (on) {
      const r = search.closest('.search').getBoundingClientRect(); const phone = shellMode() === 'phone';
      recentPop.style.top = `${Math.round(r.bottom + 8)}px`; recentPop.style.left = phone ? '' : `${Math.round(r.left)}px`; recentPop.style.width = phone ? '' : `${Math.round(Math.max(r.width, 320))}px`;
      recentPop.pmAt = at; search.setAttribute('aria-controls', 'recentpop'); search.setAttribute('aria-expanded', 'true');
      if (searchKeys.at >= 0) searchKeys.show(false); // (the page drawn again under it took the mark off the box)
    } else if (!recentPop.hidden) {
      recentPop.innerHTML = ''; recentPop.pmSig = null; searchKeys.reset();
      if (search.getAttribute('aria-controls') === 'recentpop') { search.removeAttribute('aria-controls'); search.setAttribute('aria-expanded', 'false'); }
    }
    recentPop.hidden = !on;
  };
  // The empty Search page's own (renderPage); again after a change
  const recentPage = () => {
    const box = $('#srecent', main); if (!box) return;
    recentFill(box); bindRecent(box);
  };
  const recentDraw = () => { recentSync(); if (recentEmptyPage()) recentPage(); const early = $('#searlier'); if (early && state.viewArg) { const t = document.createElement('template'); t.innerHTML = earlierHtml(state.viewArg.q); early.replaceWith(t.content); bindEarlier(); } };
  // The rows the arrows walk from the search box while the list shows (searchKeys)
  const recentRows = () => (!recentPop.hidden ? $$('[data-recent]', recentPop) : recentEmptyPage() ? $$('#srecent [data-recent]') : null);

  // ---- pressed ----
  const openRecent = (e) => {
    recentWant = false; clearTimeout(searchTimer); searchKeys.reset();
    // (a finger's press leaves the box, so the keyboard doesn't stand over the page opened; the keys go on in it)
    if (!(keyedLast && e.k === 'q')) search.blur(); else search.focus();
    recentSync();
    if (e.k === 'q') { search.value = e.t; runSearch(undefined, e.in || 'everywhere', true); return; }
    recentKeep(e);
    const site = e.k === 'song' && e.v === 'item' ? songSite({ id: e.a.id, track_id: e.lib ? 1 : null }) : null;
    if (site) openWebOrTell(site); else setView(e.v, e.a);
  };
  // What a removal or Clear all took comes back to its place by time; what was kept or taken since stays so
  const recentTake = (gone, msg) => {
    const who = recentWho(); recentWrite(recentRead().filter((x) => !gone.some((y) => recentSame(x, y)))); recentDraw();
    return toast(msg, '', { label: 'Undo', run: () => {
      if (!who || recentWho() !== who || recentOff()) return;
      const now = recentRead(); recentWrite([...now, ...gone.filter((y) => !now.some((x) => recentSame(x, y)))].sort((x, y) => (y.at || 0) - (x.at || 0))); recentDraw(); toast('Back in Recent');
    } });
  };
  const recentRemove = (e) => {
    const rows = recentRows() || $$('#searlier [data-earlier]'); const a = document.activeElement;
    const box = a && a.closest('#recentpop, #srecent, #searlier'); const x = !!(a && a.matches('[data-recentx]'));
    const walked = searchKeys.at; const at = box ? rows.indexOf(a.closest('[data-recent], [data-earlier]')) : walked;
    recentTake([e], `Removed “${e.t}” from Recent`);
    // The next one takes its place: the focus that was in the list, or the box's highlighted row
    const now = recentRows() || $$('#searlier [data-earlier]'); const to = now[Math.min(at, now.length - 1)];
    if (box && (keyedLast || box === recentPop)) ((to && at >= 0 && (x ? $('[data-recentx]', to) : to)) || search).focus({ preventScroll: true });
    else if (!box && walked >= 0) { searchKeys.reset(); if (to) { searchKeys.at = Math.min(at, now.length - 1) - 1; searchKeys.move(1); } }
  };
  const bindRecent = (box) => {
    const of = (el) => box.pmList[Number(el.dataset.recent ?? el.dataset.recentx)];
    box.onclick = (ev) => {
      const b = ev.target.closest('[data-recentx], [data-recentclear], [data-recent]'); if (!b) return;
      if (b.dataset.recentclear != null) { const ub = recentTake(recentRead(), 'Recent searches cleared'); if (keyedLast) focusUndo(ub); }
      else if (b.dataset.recentx != null) recentRemove(of(b)); else openRecent(of(b));
    };
    box.onkeydown = (ev) => {
      const row = ev.target.closest('[data-recent]'); const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
      if (ev.key === 'Delete' && row) { ev.preventDefault(); recentRemove(of(row)); }
      else if (step && row) { ev.preventDefault(); const rows = $$('[data-recent]', box); (rows[rows.indexOf(row) + step] || (step < 0 ? search : row)).focus(); }
      else if (ev.key === 'Escape' && box === recentPop) { ev.preventDefault(); ev.stopPropagation(); recentWant = false; search.focus(); recentWant = false; recentSync(); }
    };
  };
  bindRecent(recentPop);
  // (a press in the list leaves the focus in the box: losing it would close the list under the press)
  recentPop.addEventListener('mousedown', (e) => e.preventDefault());
  // (a moment later: the press that focused the box may be opening the Search page, which has its own)
  const recentAsk = () => { recentWant = true; setTimeout(recentSync); };
  for (const ev of ['focus', 'click', 'input']) search.addEventListener(ev, recentAsk);
  for (const el of [search, recentPop]) el.addEventListener('focusout', () => setTimeout(recentSync));
  window.addEventListener('resize', () => { if (!recentPop.hidden) recentSync(); });
  window.addEventListener('storage', (e) => { if (String(e.key).startsWith('pm.searches')) recentDraw(); });

  // While typing: the earlier searches that go on from the words typed, right under the box, before the sources and the results (gone once Enter
  // says the words typed are the ones meant)
  const earlierFor = (q) => (searchTyped !== q ? [] : recentRead().filter((e) => e.k === 'q' && recentFold(e.t) !== recentFold(q) && ` ${recentFold(e.t)}`.includes(` ${recentFold(q)}`)).slice(0, 4));
  const earlierHtml = (q) => { const list = earlierFor(q); return list.length ? `<div class="chips earlier" id="searlier" role="group" aria-label="Earlier searches">${list.map((e, k) => `<button class="chip" type="button" data-earlier="${k}" aria-label="${esc(recentName(e))}">${icon('search')}<span>${esc([e.t, recentIn(e)].filter(Boolean).join(' · '))}</span></button>`).join('')}</div>` : ''; };
  const bindEarlier = () => { const box = $('#searlier'); if (!box) return; const list = earlierFor(state.viewArg.q); $$('[data-earlier]', box).forEach((b) => { const e = list[Number(b.dataset.earlier)]; b.onclick = () => openRecent(e); b.onkeydown = (ev) => { if (ev.key === 'Delete') { ev.preventDefault(); recentRemove(e); } }; b.pmRecent = e; }); };

  // ---- Settings: one row, with the person's own things ----
  const recentSetting = (group, row) => {
    const ok = recentCan();
    return group('Search', row('Remember searches', ok ? `Search lists what you searched for and opened last. Kept only on this device${phoneMode() ? '' : ', until you log out'}.` : `${hereName()} keeps nothing for this page, so searches aren’t remembered.`, `<input type="checkbox" class="switch" role="switch" id="setsearches" ${ok && !recentOff() ? 'checked' : ''} ${ok ? '' : 'disabled'} aria-label="Remember searches">`));
  };
  const bindRecentSetting = () => {
    const sw = $('#setsearches', main); if (!sw) return;
    sw.onchange = () => {
      try { if (sw.checked) localStorage.removeItem(RECENT_OFF); else { localStorage.setItem(RECENT_OFF, '1'); Object.keys(localStorage).filter((k) => k.startsWith(RECENT_KEY)).forEach((k) => localStorage.removeItem(k)); } } catch { sw.checked = !sw.checked; toast(`${hereName()} couldn’t keep that`, 'error'); return; }
      toast(sw.checked ? 'Searches are remembered on this device' : 'Searches aren’t remembered any more, and the list is cleared');
    };
  };
