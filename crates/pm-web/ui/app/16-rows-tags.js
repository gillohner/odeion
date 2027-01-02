  // ---- templates -----------------------------------------------------------
  const isFav = (t) => { if (t.id != null && state.favUris.has(`track:${t.id}`)) return true; const c = t.canonical; const uri = Array.isArray(c) ? c[0] : c; const url = uri && typeof uri === 'object' ? canonicalUrl(uri) : null; return url ? state.favUris.has(url) : false; };
  const entryUriRefs = (t) => (t && Array.isArray(t.entry_uris) && t.entry_uris.length > 1 ? t.entry_uris.map((u) => (/^track:(\d+)$/.test(u) ? { track_id: Number(u.slice(6)) } : { uri: u })) : null);
  const canonicalUrl = (u) => {
    if (!u) return null;
    // The node's shape: { kind: 'recording', mbid } (fresh-eyes review: every library track
    // looked unidentified because only the older shape below was read)
    if (typeof u.kind === 'string' && u.mbid) return `https://musicbrainz.org/${u.kind.replace('_', '-')}/${u.mbid}`;
    if (u.isrc && typeof u.isrc === 'string') return 'https://musicbrainz.org/isrc/' + u.isrc;
    if (typeof u.url === 'string' && /^https?:/.test(u.url)) return u.url;
    if (u.recording) return 'https://musicbrainz.org/recording/' + (u.recording.mbid || u.recording);
    if (u.release) return 'https://musicbrainz.org/release/' + (u.release.mbid || u.release);
    if (u.release_group) return 'https://musicbrainz.org/release-group/' + (u.release_group.mbid || u.release_group);
    if (u.artist) return 'https://musicbrainz.org/artist/' + (u.artist.mbid || u.artist);
    if (u.isrc) return 'https://musicbrainz.org/isrc/' + (u.isrc.isrc || u.isrc);
    if (u.service) return u.service.url || null;
    return null;
  };
  // A library track's page id: its canonical identity when known, else lib-<id>.
  const trackPageId = (t) => { const c = Array.isArray(t.canonical) ? t.canonical[0] : t.canonical; const u = canonicalUrl(c); return u ? idOf(u) : 'lib-' + t.id; };
  const trackHasId = (t) => !!canonicalUrl(Array.isArray(t.canonical) ? t.canonical[0] : t.canonical);
  // How a song got its match (`auto`, `album_fit`, `tagged_mbid`…), when the node says
  // "Wrong match?": the owner's, for a song with a match
  const canFixMatch = (t) => isOwner() && t && t.id != null && trackHasId(t);
  const MATCH_HOW = { album_fit: 'its folder as an album', fingerprint: 'how it sounds', 'fingerprint+release': 'how it sounds', tag_match: 'its exact title, artist and length', auto: 'picked automatically', confirmed_by_user: 'you', tagged_mbid: 'the IDs in its tags', tagged_isrc: 'the ISRC in its tags' };
  // Playlists and hearts name a song the way other apps understand (its MusicBrainz entry), so a
  // file nobody has matched yet asks "Which song is this?" first (fresh-eyes review: adding your
  // own songs to a playlist failed with "no canonical identity"). Resolves to the tracks, now
  // identified, or null when the owner stops.
  // MusicBrainz asks for the node's email or website: Settings › Discover keeps it (Get started on
  // Home can be hidden or done), and its field takes the keyboard, ready to type
  const openContact = () => setView('settings', 'discover').then(() => { const c = state.view === 'settings' && $('#contact'); if (c) c.focus(); });
  // (each request of a match ends after a minute: Match on the song's page waits with it, and would be busy for good)
  const inAMinute = async (who, method, path, outerSignal, body) => {
    const ac = new AbortController();
    const why = Object.assign(new Error(`${who} didn’t answer in a minute. Try again later.`), { timedOut: true });
    const cut = setTimeout(() => { ac.signal.why = why; ac.abort(why); }, 60000);
    const onOuter = () => { ac.signal.why = Object.assign(new Error('aborted'), { silent: true }); ac.abort(ac.signal.why); };
    if (outerSignal) {
      if (outerSignal.aborted) onOuter();
      else outerSignal.addEventListener('abort', onOuter, { once: true });
    }
    try { return await api(method, path, body, { signal: ac.signal }); }
    finally { clearTimeout(cut); if (outerSignal) outerSignal.removeEventListener('abort', onOuter); }
  };
  // One "Which song is this?" at a time: { tid, name, still, ac, told }, from its lookup until its dialog is closed. One
  // asked for meanwhile is told which song is being looked up (`told`: those words aren't replaced by the lookup's
  // own, due a moment later); the lookup of a page that was left is called off
  let whichActive = null;
  const whichWait = (name) => `Still looking up “${name}”. One song at a time.`;
  const takeWhichSlot = (tid, name, still) => {
    if (whichActive) {
      if (whichActive.still()) {
        whichActive.told = true;
        clearTimeout(whichActive.retell);
        toast(whichWait(whichActive.name));
        const cur = whichActive; const said = toast.said;
        cur.retell = setTimeout(() => {
          if (whichActive === cur && cur.still() && !cur.ac.signal.aborted && !whichSaving.has(cur.tid) && toast.said === said) toast(cur.looking, 'wait');
        }, 3850);
        return null;
      }
      clearTimeout(whichActive.retell);
      whichActive.ac.abort();
    }
    const slot = { tid, name, still, ac: new AbortController(), looking: `Looking up “${name}” on MusicBrainz…`, retell: null };
    whichActive = slot;
    return slot;
  };
  const whichSaving = new Map(); // a match being saved on the node, by track: asked for again, that song waits for it
  // Saves the match picked for a song; null: not saved, and said
  const saveMatch = async (t, pick, picked) => {
    const libGen = state.libGen || 0;
    try {
      const done = await inAMinute('The node', 'POST', `/library/suggestions/${pick}/accept?track_id=${encodeURIComponent(t.id)}${picked ? `&recording_mbid=${encodeURIComponent(picked.recording_mbid)}` : ''}`);
      rememberTracks([done], libGen);
      return done;
    } catch (e) {
      // Accepted on the node, answered past a minute: read the song again and take it as done if stored
      if (e && e.timedOut && t.id != null) {
        const ac = new AbortController(); const cut = setTimeout(() => ac.abort(), 10000);
        const g2 = state.libGen || 0;
        try {
          const now = await api('GET', `/library/tracks/${encodeURIComponent(t.id)}`, undefined, { signal: ac.signal });
          const rec = [].concat((now && now.canonical) || []).find((c) => c.kind === 'recording');
          if (rec && (!picked || rec.mbid === picked.recording_mbid)) { rememberTracks([now], g2); return now; }
        } catch { /* keep the original timeout message */ } finally { clearTimeout(cut); }
      }
      toast(e.message, 'error');
      return null;
    }
  };
  const whichSong = async (t, stillOpen, slot = null) => {
    const owned = !slot;
    const gen = navGen;
    const still = stillOpen || (() => navGen === gen);
    if (owned) {
      slot = takeWhichSlot(t && t.id, songTitle(t), still);
      if (!slot) return null;
    }
    try {
      if (!still() || slot.ac.signal.aborted) return null;
      const saving = whichSaving.get(t.id);
      if (saving) {
        if (whichActive === slot) whichActive = null;
        const words = `Saving the match for “${songTitle(t)}”…`; toast(words, 'wait');
        try { return await saving; } finally { toastDone(words); }
      }
      const who = artists(t);
      // (said only when it takes a moment: a quick answer opens its dialog with no flash of words first)
      const looking = slot.looking || `Looking up “${songTitle(t)}” on MusicBrainz…`; const slow = setTimeout(() => { if (still() && !slot.ac.signal.aborted && !slot.told) toast(looking, 'wait'); }, 400);
      const page = navCtl.signal; const left = () => { if (!still()) toastDone(looking); }; page.addEventListener('abort', left, { once: true }); // (its words don't stay on the next page)
      let c; try { c = await inAMinute('MusicBrainz', 'GET', `/library/tracks/${t.id}/candidates`, slot.ac.signal); } catch (e) { if (still() && !(e && e.silent)) toast(e.message, 'error'); return null; } finally { clearTimeout(slow); clearTimeout(slot.retell); page.removeEventListener('abort', left); toastDone(looking); toastDone(whichWait(slot.name)); }
      if (!still() || slot.ac.signal.aborted) return null;
      const about = `“${songTitle(t)}”${who ? ` by ${who}` : ''}`;
      if (c.needs_contact) {
        const go = await choiceDialog({ title: 'Which song is this?', text: `Collections and bookmarks name each song the way other apps understand, by its entry in MusicBrainz (the open music encyclopedia). To look ${about} up there, the node first needs your email or website.`, choices: [{ label: 'Add it', value: 'contact', primary: true }] });
        if (go) openContact();
        return null;
      }
      if (!c.suggestions.length) {
        const byHand = isOwner() && offers('library-admin'); // (the page that takes a title and artist typed by hand: renderFixMatches)
        const next = await choiceDialog({ title: 'Which song is this?', text: `MusicBrainz has nothing that matches ${about}${who ? '' : ' (the file has no artist)'}, so it can't go into collections or bookmarks yet. You can still play it and queue it. Giving the file its proper title and artist tags usually fixes this${byHand ? ', or search for it by hand' : ''}.`, choices: [...(byHand ? [{ label: 'Search MusicBrainz…', value: 'search' }] : []), { label: 'OK', value: 'ok', primary: true }] });
        if (next === 'search') setView('identify', { fix: [t.id] });
        return null;
      }
      const mins = (ms) => (ms ? fmt(ms) : '');
      const pick = await choiceDialog({ title: 'Which song is this?', text: `Collections and bookmarks name each song by its entry in MusicBrainz (the open music encyclopedia). Pick the one that is ${about}${t.duration_ms ? ` (${mins(t.duration_ms)})` : ''}; it is remembered for this file.`, choices: c.suggestions.map((x, k) => ({ label: `${recTitle(x)}${x.artist ? ` · ${x.artist}` : ''}`, note: [x.release_title, `${Math.round(x.score * 100)}% match`].filter(Boolean).join(' · '), value: x.id, primary: k === 0 })) });
      // Dialog is closed: release the UI slot before saving on the node
      if (whichActive === slot) whichActive = null;
      if (pick == null) return null;
      const kept = saveMatch(t, pick, c.suggestions.find((x) => x.id === pick)); whichSaving.set(t.id, kept);
      try { return await kept; } finally { whichSaving.delete(t.id); }
    } finally {
      if (owned && whichActive === slot) whichActive = null;
    }
  };
  // "Wrong match?" (owner, 2026-11-11): the Confirm matches view for songs that have a match, each
  // with its match now, the options it was chosen from, a MusicBrainz search and "Not matched".
  // Nothing changes until Save; a choice names the match the page showed (409: reload).
  // Songs none of which has a match (an unmatched album's Match): the same page, named Match songs.
  const renderFixMatches = async (ids, unmatched = false) => {
    const gen = state.idGen = (state.idGen || 0) + 1;
    const live = () => state.view === 'identify' && state.idGen === gen;
    let title = unmatched ? 'Match songs' : 'Wrong match?';
    main.innerHTML = pageHead(title, null) + '<p class="muted small idloading" role="status">Loading the songs’ matches…</p>';
    let page; let st;
    try { [page, st] = await Promise.all([api('GET', `/library/identify/fix?tracks=${ids.map(Number).join(',')}`), api('GET', '/library/identify').catch(() => null)]); } catch (e) { if (live()) main.innerHTML = pageHead(title, null) + emptyState('search', 'Couldn’t load these songs', e.message); return; }
    if (!live()) return;
    const noneMatched = page.albums.every((a) => a.songs.every((g) => !g.current));
    // (it stays Match songs after a Save there, when the songs now have their matches)
    if (page.albums.length) title = unmatched || noneMatched ? 'Match songs' : 'Wrong match?';
    const files = !st ? '' : st.write_ids ? '"Write IDs into my files" is on: the file’s IDs are replaced or removed (its tags are backed up first).' : 'Your files stay as they are ("Write IDs into my files" is off).';
    const how = (o) => (o.source === 'fingerprint' ? 'audio fingerprint' : o.source === 'album' ? 'the folder as an album' : 'search');
    const recOf = (o) => o.recording_mbid || o.recording;
    // Each song's options: the kept ones, then what a search found (by recording, once each)
    const extra = new Map(); const chosen = new Map();
    const optRow = (t, o, k) => `<div class="idopt idpick"><input type="radio" id="fx-${t.id}-${k}" name="fx-${t.id}" value="${esc(recOf(o))}" data-rel="${esc(o.source === 'album' ? (o.release_mbid || '') : '')}" ${chosen.get(t.id) === recOf(o) ? 'checked' : ''}><label class="grow" for="fx-${t.id}-${k}"><span class="name">${esc(recTitle(o))} <span class="muted small">${esc(o.artist || '')}</span></span><span class="sub">${o.release_title ? esc(o.release_title) + ' · ' : ''}${how(o)} · ${Math.round((o.score || 0) * 100)}%</span></label><a class="idmb small" href="https://musicbrainz.org/recording/${esc(recOf(o))}" target="_blank" rel="noopener" aria-label="${esc(`${recTitle(o)} on MusicBrainz`)}">MusicBrainz ${icon('external')}</a></div>`;
    const songHtml = (g) => {
      const t = g.track; const cur = g.current;
      const seen = new Set(cur ? [cur.recording_mbid] : []);
      const opts = [...g.options, ...(extra.get(t.id) || [])].filter((o) => { const r = recOf(o); if (seen.has(r)) return false; seen.add(r); return true; });
      const now = cur ? `<div class="idopt idpick"><input type="radio" id="fx-${t.id}-keep" name="fx-${t.id}" value="keep" ${chosen.get(t.id) === 'keep' ? 'checked' : ''}><label class="grow" for="fx-${t.id}-keep"><span class="name">Keep this match${cur.auto ? ' <span class="pill" data-auto>auto</span>' : ''}</span><span class="sub">${cur.auto ? 'Picked automatically: used in Odeion, not written into your file until you keep it here' : `Matched by ${esc(MATCH_HOW[cur.source] || cur.source)}`}</span></label><a class="idmb small" href="https://musicbrainz.org/recording/${esc(cur.recording_mbid)}" target="_blank" rel="noopener" aria-label="The match now on MusicBrainz">MusicBrainz ${icon('external')}</a></div>` : '';
      const body = cur && cur.from_tags && !(st && st.write_ids) ? '<p class="small muted">Its file’s tags name this recording: turn on Write IDs into my files (Your library › Node library › Identify) to change it here, or correct the tags.</p>'
        : `${now}${opts.map((o, k) => optRow(t, o, k)).join('')}<div class="idopt idpick"><input type="radio" id="fx-${t.id}-none" name="fx-${t.id}" value="none" ${chosen.get(t.id) === 'none' ? 'checked' : ''}><label class="grow small" for="fx-${t.id}-none">Not matched <span class="muted">(none of these: the song stays without a match)</span></label></div><div class="idopt idpick idlater"><input type="radio" id="fx-${t.id}-same" name="fx-${t.id}" value="" ${!chosen.get(t.id) ? 'checked' : ''}><label class="grow small muted" for="fx-${t.id}-same">No change</label></div><form class="toolbar" data-find="${t.id}"><input class="input" name="q" placeholder="Title and artist on MusicBrainz" aria-label="${esc(`Search MusicBrainz for ${songTitle(t)}`)}" autocomplete="off"><button class="btn sm" type="submit">Search</button></form>`;
      return `<div class="idrow" data-track="${t.id}" data-status="${esc(g.status)}"><div class="idfile"><div class="name">${t.track_no ? `<span class="muted">${t.track_no}.</span> ` : ''}${esc(songTitle(t))}</div><div class="sub">${esc([artists(t), t.duration_ms ? fmt(t.duration_ms) : '', (t.file.path || '').split('/').pop()].filter(Boolean).join(' · '))}</div>${cur ? '' : '<p class="small muted">No match now.</p>'}</div><div class="idopts" role="radiogroup" aria-label="${esc(songTitle(t))}">${body}</div></div>`;
    };
    const draw = (focusSel = null, fallbackSel = null) => {
      // None of the songs is in the library now (Back or a reload brings the page back for songs
      // removed since; the node leaves missing songs out): say so, and the way on, not a bare intro
      if (!page.albums.length) {
        main.innerHTML = pageHead(title, null) + emptyState('search', 'These songs are no longer in your library', `They were removed, or moved to another folder. If one was moved, find it in Songs and choose ${title === 'Match songs' ? 'Which song is this?' : 'Wrong match?'} in its menu.`, { id: 'fxsongs', label: 'Open Songs' });
        $('#fxsongs', main).onclick = () => setView('tracks');
        return;
      }
      const prevFinds = Object.fromEntries($$('[data-find]', main).map((el) => [el.dataset.find, el.q.value]));
      // Working on another song when an answer comes: the focus stays there, in its search box with the caret
      // (outside the page, as in the search box or on the player, it stays by itself)
      const on = focusSel && !lostFocus() && !document.activeElement.closest(fallbackSel) ? document.activeElement : null;
      const spot = (el) => { const f = el.closest('[data-find]'); const r = el.closest('.idrow[data-track]'); return !main.contains(el) ? null : f ? `[data-find="${f.dataset.find}"] ${el.tagName.toLowerCase()}` : el.id ? `#${CSS.escape(el.id)}` : el.matches('a.idmb[href]') && r ? `.idrow[data-track="${CSS.escape(r.dataset.track)}"] a.idmb[href="${CSS.escape(el.getAttribute('href'))}"]` : el.dataset.fixsave != null ? `[data-fixsave="${el.dataset.fixsave}"]` : el.matches('summary') ? 'details.idhow > summary' : null; };
      const elsewhere = on ? { sel: spot(on), s: on.selectionStart, e: on.selectionEnd } : null;
      const say = title === 'Match songs' ? `Pick the right recording, search MusicBrainz for it, or choose Not matched. ${esc(files)}` : `Pick the right recording, search MusicBrainz for it, or choose Not matched. The match you replace is never picked again for this song. ${esc(files)} Tags you already published on Pubky for the old match stay on it.`;
      // (on a phone it folds under the title, as Confirm matches' does, so the first choice is on the first screen)
      const opened = !!$('#main details.idhow[open]'); // (a search redraws the page: an opened fold stays open)
      const intro = shellMode() === 'phone' ? `<details class="idhow small"${opened ? ' open' : ''}><summary class="muted">${title === 'Match songs' ? 'How matching works' : 'How fixing a match works'}</summary><p class="muted idintro">${say}</p></details>` : `<p class="muted small idintro">${say}</p>`;
      const albumHtml = (a, ai) => `<section class="section idalbum" data-album="${ai}"><div class="section-head"><h3>${esc(a.album || a.key.split('/').filter(Boolean).slice(-1)[0] || 'Library')}${a.artist ? ` <span class="muted small">${esc(a.artist)}</span>` : ''}</h3><span class="muted small">${countOf(a.songs.length, 'songs')}</span></div><div class="list">${a.songs.map(songHtml).join('')}</div><div class="actions idconfirm"><button class="btn primary" type="button" data-fixsave="${ai}">Save</button><span class="small muted" role="status" data-fixout="${ai}"></span></div></section>`;
      main.innerHTML = pageHead(title, page.songs) + intro + page.albums.map(albumHtml).join('');
      $$('[data-find]', main).forEach((el) => { if (prevFinds[el.dataset.find]) el.q.value = prevFinds[el.dataset.find]; });
      $$('.idrow input[type=radio]', main).forEach((r) => r.onchange = () => chosen.set(Number(r.name.slice(3)), r.value));
      $$('[data-find]', main).forEach((f) => f.onsubmit = async (e) => {
        e.preventDefault(); const id = Number(f.dataset.find); const q = f.q.value.trim(); const b = $('button', f); b.disabled = true;
        try {
          const c = await api('GET', `/library/tracks/${id}/candidates${q ? `?q=${encodeURIComponent(q)}` : ''}`);
          if (!live()) return;
          if (c.needs_contact) { b.disabled = false; focusUndo(toast('MusicBrainz needs your email or website first', 'error', { label: 'Add it', run: openContact })); return; }
          const found = c.found || [];
          let g = null;
          for (const a of page.albums) { g = a.songs.find((x) => x.track.id === id); if (g) break; }
          const seenBefore = new Set([...(g && g.current ? [g.current.recording_mbid] : []), ...((g && g.options) || []).map(recOf), ...(extra.get(id) || []).map(recOf)]);
          const firstNew = found.find((o) => !seenBefore.has(recOf(o)));
          extra.set(id, [...(extra.get(id) || []), ...found]);
          if (!found.length) {
            toast('MusicBrainz found nothing strong for that');
            const mine = lostFocus() || f.contains(document.activeElement);
            b.disabled = false;
            if (mine) f.q.focus();
            return;
          }
          const targetVal = firstNew ? recOf(firstNew) : (g && g.current && recOf(found[0]) === g.current.recording_mbid ? 'keep' : recOf(found[0]));
          draw(`.idrow[data-track="${id}"] input[value="${CSS.escape(targetVal)}"]`, `[data-find="${id}"]`);
        } catch (err) { toast(err.message, 'error'); b.disabled = false; }
      });
      $$('[data-fixsave]', main).forEach((btn) => btn.onclick = async () => {
        const ai = Number(btn.dataset.fixsave); const a = page.albums[ai]; const out = $(`[data-fixout="${ai}"]`, main);
        const todo = a.songs.filter((g) => chosen.get(g.track.id));
        if (!todo.length) { out.textContent = 'Nothing chosen'; return; }
        btn.disabled = true; out.textContent = 'Saving…'; let done = 0; let failed = null; let notWritten = 0;
        for (const g of todo) {
          const v = chosen.get(g.track.id); const cur = g.current ? g.current.recording_mbid : null;
          const input = $(`input[name="fx-${g.track.id}"]:checked`, main);
          const body = v === 'none' ? { none: true, expect: cur } : v === 'keep' ? { recording_mbid: cur, expect: cur } : { recording_mbid: v, release_mbid: (input && input.dataset.rel) || null, expect: cur };
          try { const r = await api('POST', `/library/tracks/${g.track.id}/match`, body); done++; if (r.files && !r.files.written) notWritten++; } catch (e) { failed = e.message; break; }
        }
        const word = todo.every((g) => !g.current) ? 'matched' : 'corrected';
        toast(`${countOf(done, 'songs')} ${word}${notWritten ? `; IDs not written into ${countOf(notWritten, 'files')}` : ''}${failed ? `; stopped: ${failed}` : ''}`, failed || notWritten ? 'error' : '');
        if (!live()) return;
        // What was saved is the page's now; a stale choice shows as it stands
        if (failed) { await renderFixMatches(ids, title === 'Match songs'); return; }
        await renderFixMatches(ids, title === 'Match songs');
      });
      if (elsewhere) {
        const to = elsewhere.sel && $(elsewhere.sel, main);
        if (to) { to.focus({ preventScroll: true }); if (to.matches('[data-find] input')) to.setSelectionRange(elsewhere.s, elsewhere.e); }
      } else if (focusSel) { const to = $(focusSel, main) || $(`${fallbackSel} input`, main); if (to) to.focus({ preventScroll: true }); }
    };
    draw();
  };
  // A song's name on its row: a song with no title says "Untitled", not an empty line above its
  // artists (also the heading of a ⋯ menu for something with no title, and the song on the match
  // pages and in Which song is this?)
  const songTitle = (t) => t.title || 'Untitled';
  // A MusicBrainz suggestion with no title of its own: the same name in Which song is this? and on
  // the match pages (not the song's name, which would claim it is that song)
  const recTitle = (o) => o.title || 'Untitled recording';
  // The album has its own column; where the window is too narrow for it (the desktop layout under
  // 900 px) it joins the artist line instead (.by-album), so the title keeps the width. Its dot
  // (.by-dot) goes when the song has no artists (app.css). Both are links to the album page, as the
  // title and artists are: Ctrl/⌘-click or a middle click opens it in a new tab.
  // A list's running number (not an album's track numbers) marks its rows .seq: a phone leaves it
  // out (app.css)
  // The songs a row starts: from it on, without those a filter hides (Bookmarks')
  const tracksFrom = (list, tracks, i) => { const hid = new Set(list ? $$('.track.filtered[data-i]', list).map((r) => Number(r.dataset.i)) : []); return tracks.filter((_, k) => k >= i && !hid.has(k)); };
  const trackRows = (tracks, { showAlbum = true, numbers = 'index', key = 'tr', start = 0, bare = false, libGen = state.libGen || 0 } = {}) => {
    rememberTracks(tracks, libGen);
    const z = currentZone(); const np = z && z.now_playing;
    // A phone without a node has no artist pages or matching: its songs name their artists only
    const ownOnly = phoneMode() && !offers('library');
    const rows = tracks.map((t, k) => {
      const i = start + k;
      const cur = np && np.item.uri === 'track:' + t.id;
      const fav = isFav(t); const can = trackHasId(t);
      return `<div class="track ${showAlbum ? '' : 'compact'} ${cur ? 'cur' : ''}${numbers === 'track' ? '' : ' seq'}" data-i="${i}" data-tid="${t.id}"${cur ? ' aria-current="true"' : ''}>
        <div class="no"><span class="num">${numbers === 'track' ? (t.track_no ?? '') : i + 1}</span><button class="rowplay" data-act="play" title="Play from here" aria-label="${esc(rowWords.play(t.title))}">${icon('play')}</button></div>
        <div class="main-col"><div class="title"><a class="lnk" data-act="song" href="${esc(pathFor('item', { kind: 'song', id: trackPageId(t) }))}"${rowLinkTab()}>${esc(songTitle(t))}</a>${dlHas(t.id) ? dlMark() : ''}${can || ownOnly ? '' : `<button class="idmark" data-act="identify" title="Not matched to a known song yet. Matching lets other apps and people on Pubky recognise it; it plays fine either way">Match</button>`}</div><div class="by">${ownOnly ? esc((t.artists || []).map((a) => a.name).join(', ')) : artistLinksHtml({ ...t, track_id: t.id }, rowLinkTab())}${showAlbum && t.album ? `<span class="by-album"><span class="by-dot"> · </span><a class="lnk" data-act="album" data-album="${t.album.id}" href="${esc(pathFor('item', { kind: 'album', id: 'lib-' + t.album.id }))}"${rowLinkTab()}>${esc(t.album.title)}</a></span>` : ''}</div></div>
        ${showAlbum ? `<div class="album-col">${t.album ? `<a class="lnk" data-act="album" data-album="${t.album.id}" href="${esc(pathFor('item', { kind: 'album', id: 'lib-' + t.album.id }))}"${rowLinkTab()}>${esc(t.album.title)}</a>` : ''}</div>` : ''}
        <div class="fmt-col"><span class="fmt ${LOSSY[t.file && t.file.container] ? 'lossy' : ''}">${esc(fileFormat(t.file))}</span></div>
        <div class="dur">${t.duration_ms ? fmt(t.duration_ms) : ''}</div>
        <div class="row-actions has-more">
          <button class="icon-btn heart ${fav ? 'on' : ''}" data-act="fav" aria-pressed="${fav}" title="${fav ? 'Remove from Bookmarks' : 'Add to Bookmarks'}" aria-label="${esc(heartWords(fav, t.title))}">${icon(fav ? 'bookmark-fill' : 'bookmark')}</button>
          <button class="icon-btn" data-act="next" title="Play next" aria-label="${esc(rowWords.next(t.title))}">${icon('playnext')}</button>
          <button class="icon-btn" data-act="add" title="Add to queue" aria-label="${esc(rowWords.add(t.title))}">${icon('plus')}</button>
          <button aria-haspopup="menu" aria-expanded="false" class="icon-btn" data-act="more" title="More" aria-label="${esc(rowWords.more(t.title))}">${icon('more')}</button>
        </div>
      </div>`;
    }).join('');
    return bare ? rows : `<div class="tracks" data-list="${key}">${rows}</div>`;
  };
  // Track rows on #main: one listener, bound once, reading the current page's lists (every render
  // used to add another, so ⋯ ran once per visit with the lists of pages left behind)
  let rowLists = {}; let rowsBound = false;
  // Where the click before this one landed, for both kinds of song row: a library row's list, place
  // and song (bindTrackRows), or a playlist's, album's or search's row: its box, place and song (its id,
  // or its address when it has none) (bindSongRows). A redraw keeps them. Every click counts, also one
  // off the rows (''). One on a row's own button or link counts as '' (the heart, then a quick click on
  // the row, plays it), but its play button counts as the row (that click already started it). One that
  // only closes a ⋯ menu (showMenu's outside click, which the menu takes) counts as '' too: the next
  // quick click on the row plays it rather than being held as a double click's second.
  const trackSpot = (el) => { const row = el && el.closest && el.closest('[data-list] .track'); return row ? `t:${row.closest('[data-list]').dataset.list}:${row.dataset.i}:${row.dataset.tid || ''}` : ''; };
  const srowSpot = (r) => `s:${(r.closest('[id]') || {}).id || ''}:${r.dataset.srow}:${r.dataset.tid || r.dataset.suri || ''}`;
  // (a service's own album page: its rows, by place and address)
  const srcSpot = (r) => `a:${r.dataset.i}:${r.dataset.np || ''}`;
  const rowSpot = (el) => { const r = el && el.closest && el.closest('[data-srow], .src-tracks > .track'); return !r ? trackSpot(el) : r.matches('[data-srow]') ? srowSpot(r) : srcSpot(r); };
  let clickWas = ''; let clickLast = '';
  document.addEventListener('click', (e) => {
    const t = e.target; const own = t.closest && t.closest('a, button, input'); const menuTakes = !menuEl.hidden && !menuEl.contains(t);
    clickWas = clickLast; clickLast = menuTakes || (own && !own.matches('[data-act="play"], [data-splay], .src-tracks [data-aplay]')) ? '' : rowSpot(t);
  }, true);
  // (a song's row as the list has it now: in its place, else wherever it is)
  const trackRowNow = (tid, k) => { const s = `.track[data-tid="${CSS.escape(String(tid))}"]`; return $(`${s}[data-i="${k}"]`, main) || $(s, main); };
  const pendingMenus = new Set();
  let pendingMenusObserved = false;
  const ensurePendingMenuObserver = () => {
    if (pendingMenusObserved || typeof main === 'undefined' || !main) return;
    pendingMenusObserved = true;
    new MutationObserver(() => {
      for (const m of pendingMenus) {
        if (m.done || m.gen !== navGen) { pendingMenus.delete(m); continue; }
        const next = liveMenuAnchor(m.cur);
        if (!next || next === m.cur || !next.isConnected) continue;
        m.cur = next;
        busy(next, () => m.p, { type: 'redrawn' });
      }
    }).observe(main, { childList: true, subtree: true });
  };
  const trackPendingMenu = (btn, promise) => {
    if (!promise || typeof promise.then !== 'function') return promise;
    ensurePendingMenuObserver();
    const m = { cur: btn, gen: navGen, done: false, p: null };
    m.p = Promise.resolve(promise).finally(() => { m.done = true; pendingMenus.delete(m); });
    pendingMenus.add(m);
    return m.p;
  };
  const bindTrackRows = (container, pageLists) => {
    rowLists = pageLists; if (rowsBound) return; rowsBound = true;
    ensurePendingMenuObserver();
    // A song row's second click of a double click selects no word of it (the first one plays). This
    // stays on every row: a word selected on the next row would hold that row's click
    container.addEventListener('mousedown', (e) => { if (e.detail > 1 && e.target.closest('[data-list] .track') && !e.target.closest('a, button, input, select, textarea, label')) e.preventDefault(); });
    onBusy(container, 'click', async (e) => {
      const lists = rowLists;
      // (a service album's rows have their own handlers: their ⋯ is not a library song's)
      if (e.target.closest('.src-tracks')) return;
      const btn = e.target.closest('[data-act]');
      // A click on the row plays from there, as a playlist's or an album's song row does: with a mouse
      // too, not only on a touch screen (no hover to reveal the play button). Its names and buttons keep
      // their own click (on a phone the names take no taps, app.css, so a tap there plays), and the
      // second click of a double click, or a drag that selects the row's text, doesn't start it. Only a
      // selection with words in it that starts or ends in the row holds it (a mouse drag's click has
      // both ends there): on a touch screen the rows can't be selected, so a selection made elsewhere
      // stays, even one across the rows or an empty one inside a row, and a tap on the row plays.
      // A quick tap on the next row can come as a double tap's second (a phone counts taps up to 100 dp
      // apart, more than a row), so only a second click on the row the first one hit is held.
      if (!btn) {
        const row = e.target.closest('.track'); const list = row && row.closest('[data-list]');
        if (row && row.closest('.selecting')) { const c = $('.selbox input', row); if (c && !e.target.closest('.selbox, a, button, input')) { c.checked = !c.checked; c.dispatchEvent(new Event('change', { bubbles: true })); } return; }
        const again = e.detail > 1 && clickWas === trackSpot(row);
        const sel = getSelection(); const picked = !!row && String(sel) !== '' && (row.contains(sel.anchorNode) || row.contains(sel.focusNode));
        if (row && list && !again && !picked && !e.target.closest('a, button, input')) { const ts = lists[list.dataset.list] || []; state.startAnchor = null; playTracks(tracksFrom(list, ts, Number(row.dataset.i)), true); }
        return;
      }
      const row = btn.closest('.track'); const list = btn.closest('[data-list]');
      const tracks = lists[list ? list.dataset.list : 'tr'] || [];
      const i = Number(row ? row.dataset.i : -1);
      const act = btn.dataset.act;
      // (the album, in its column or the artist line, is a real link, inline in the line so a long name
      // ends in "…": Ctrl or middle click opens a new tab)
      if (act === 'album') { if (btn.tagName === 'A') { if (opensElsewhere(e)) return; e.preventDefault(); } if (phoneMode() && !offers('library')) { setView('item', { kind: 'album', id: 'lib-' + btn.dataset.album }); return; } setView('album', Number(btn.dataset.album)); return; }
      if (act === 'identify') {
        const t = tracks[i]; if (!t) return;
        const gen = navGen; const watch = watchAct(true, 'dialog'); let done;
        try { done = await whichSong(t); } finally { watch.stop(); }
        // (the list may have been drawn again while the dialog was open: its row now)
        const cur = row.isConnected ? row : trackRowNow(t.id, i);
        const [match, song, more] = ['identify', 'song', 'more'].map((a) => cur && $(`[data-act="${a}"]`, cur));
        if (done) {
          // (nor is another song's place in the list taken: a filter typed meanwhile fills the same list anew)
          if (cur) { const box = cur.closest('[data-list]'); const now = rowLists[box ? box.dataset.list : 'tr'] || []; const k = Number(cur.dataset.i); if (now[k] && now[k].id === t.id) now[k] = done; }
          if (song) song.href = pathFor('item', { kind: 'song', id: trackPageId(done) });
          if (match) match.remove();
          toast(`Identified: ${songTitle(done)}`);
        }
        const to = (done ? [song, more] : [match, more, song]).find((el) => el && shown(el) && el.tabIndex >= 0);
        if (to && keyedLast && !watch.acted() && gen === navGen && lostFocus()) to.focus({ preventScroll: true });
        return;
      }
      if (act === 'song') {
        // A real link (Tab reaches it, Enter opens it); Ctrl or middle click opens the page in a new tab
        if (opensElsewhere(e)) return;
        e.preventDefault();
        const t0 = (lists[list ? list.dataset.list : 'tr'] || [])[Number(btn.closest('.track').dataset.i)]; if (!t0) return;
        setView('item', { kind: 'song', id: trackPageId(t0) });
        return;
      }
      if (i < 0) return;
      if (act === 'play') playTracks(tracksFrom(list, tracks, i), true);
      else if (act === 'next') playTracks([tracks[i]], false, 'next');
      else if (act === 'add') playTracks([tracks[i]], false, 'end');
      else if (act === 'more') {
        const seed = tracks[i];
        const tracksNow = () => {
          const curBtn = liveMenuAnchor(btn);
          const r = curBtn && curBtn.closest ? curBtn.closest('.track') : null;
          const l = r && r.closest('[data-list]');
          const nowList = rowLists[l ? l.dataset.list : list.dataset.list] || [];
          const k = r ? Number(r.dataset.i) : -1;
          if (k >= 0 && nowList[k] && (seed.id == null || nowList[k].id === seed.id)) return [nowList[k]];
          const found = seed && seed.id != null ? nowList.find((t) => t && t.id === seed.id) : null;
          return [found || seed];
        };
        return trackPendingMenu(btn, trackMenu(btn, [seed], {
          tracksNow,
          live: () => { const a = liveMenuAnchor(btn); return a && a.isConnected ? a : null; },
        }));
      }
      else if (act === 'fav') {
        const on = btn.classList.contains('on');
        const t = tracks[i];
        try {
          const meta = trackFavMeta(t);
          const refs = on ? trackFavRefs(t) : null;
          if (refs) {
            await removeFavourites(refs, true, false, meta);
            setHeart(btn, isFav(t), t.title);
          } else if (await setFavourite({ track_id: t.id }, !on, true, false, meta)) {
            setHeart(btn, !on, t.title);
          }
        } catch (er) { toast(er.message, 'error'); }
      }
    });
  };
  // Try again on an artist's releases (the artist's page and View all) reads the page again: the focus goes
  // to the new Try again, else to the first group of releases or the page's heading (retryPage)
  const bindRelRetry = () => {
    const rr = $('#irelretry', main); if (!rr) return;
    rr.onclick = () => retryPage(() => { state.viewArg.tries = 0; state.viewArg.aboutTries = 0; state.viewArg.refresh = 1; render(); return latestDraw(navGen); },
      () => $('#irelretry', main) || ($('[data-gone]', main) && $('[data-back]', main)) || $('#ialbums .relsec h3', main), rr);
  };
  const fmtOf = (id) => (state.formats && state.formats.get(id)) || null;
  const fmtBadge = (id) => { const f = fmtOf(id); return f ? `<span class="fmt ${f.dsd || f.hi_res ? 'hi' : f.lossless ? '' : 'lossy'}" title="Best file on this album">${esc(f.label)}</span>` : ''; };
  // A tile's line under its title in a span of its own, so a long artist name is what is shortened
  // with "…" and the quality badge after it stays whole (app.css .tile .a > .at)
  const tileLine = (text) => (text ? `<span class="at">${esc(text)}</span>` : '');
  const tile = (a) => `<button class="tile" data-album="${a.id}"${a.release_mbid ? ` data-mbid="${esc(a.release_mbid)}"` : ''}${a.release_group_mbid ? ` data-rgmbid="${esc(a.release_group_mbid)}"` : ''} title="${esc(a.title)}">${art(a.id, a.title, '', 'library', true, `<span class="tile-play" data-tileplay="${a.id}" role="button" title="Play album">${icon('play')}</span>`)}<div class="t">${esc(a.title)}${dlAlbum(a.id) ? dlMark() : ''}</div><div class="a">${tileLine([a.album_artist, a.year].filter(Boolean).join(' · '))}${fmtBadge(a.id)}</div>${coverFrom('library')}</button>`;
  // People on Pubky (STEWARD-UX-PEOPLE.md): profiles from Nexus via the node, cached here too.
  const profileCache = new Map();
  const loadProfiles = async (ids) => {
    const fresh = new Map();
    const want = [...new Set(ids)].filter((x) => !profileCache.has(x)).slice(0, 50);
    if (want.length) {
      try {
        (await api('GET', `/profiles?ids=${want.join(',')}`)).forEach((c) => {
          fresh.set(c.id, c);
          if (c.follow_known !== false) profileCache.set(c.id, c);
        });
      } catch { /* names wait */ }
    }
    return [...new Set(ids)].map((x) => profileCache.get(x) || fresh.get(x)).filter(Boolean);
  };
  // Who made a shared collection, by name: the short key until their profile is read (a person
  // Nexus and their homeserver don't know keeps the key). `authorName` is for a line drawn now,
  // `authorKey` marks it so `fillAuthorNames` puts the name in once the profiles come.
  const authorName = (id) => { const k = bareKey(id || ''); const c = profileCache.get(k); return c && c.known && c.name ? c.name : shortKey(k); };
  const authorKey = (id, wrap = 'span') => {
    const k = bareKey(id || '');
    return PUBKY_KEY_RE.test(k) ? `<${wrap} data-pkey="${esc(k)}">${esc(authorName(k))}</${wrap}>` : `<${wrap}>${esc(shortKey(id || ''))}</${wrap}>`;
  };
  // A list drawn again before its first read answers (Collections draws its followed tiles from the
  // node's copy, then fresh) waits for that read instead of sending the same one again
  const authorReads = new Map();
  const fillAuthorNames = async (root) => {
    const els = root ? $$('[data-pkey]', root) : [];
    if (!els.length) return;
    const ids = [...new Set(els.map((e) => e.dataset.pkey))];
    const want = ids.filter((x) => !profileCache.has(x) && !authorReads.has(x));
    if (want.length) {
      const read = loadProfiles(want).finally(() => want.forEach((x) => { if (authorReads.get(x) === read) authorReads.delete(x); }));
      want.forEach((x) => authorReads.set(x, read));
    }
    const cards = (await Promise.all([...new Set(ids.map((x) => authorReads.get(x)).filter(Boolean))])).flat();
    const named = new Map();
    for (const x of ids) { const c = profileCache.get(x) || cards.find((y) => y.id === x); if (c && c.known && c.name) named.set(x, c.name); }
    for (const e of els) {
      const name = named.get(e.dataset.pkey);
      if (!name || !e.isConnected || e.textContent === name) continue;
      const was = e.textContent; e.textContent = name;
      // a tile or row named by its aria-label says the name too
      const host = e.closest('[aria-label]');
      if (host) host.setAttribute('aria-label', host.getAttribute('aria-label').split(was).join(name));
    }
  };
  const face = (c, size = 'sm') => (c.avatar ? `<span class="facewrap ${size}"><span class="face-bg ${size} mono" aria-hidden="true" style="background:hsl(${hue(c.id)} 35% 34%)">${esc(initials(c.name))}</span><img class="face ${size}" src="${esc(imgSrc(c.avatar))}" alt="" loading="lazy" data-err="remove"></span>` : `<span class="face ${size} mono" style="background:hsl(${hue(c.id)} 35% 34%)">${esc(initials(c.name))}</span>`);
  const peopleMenu = (anchor, title, cards, more = 0) => showMenu(anchor, [{ title }, ...cards.map((c) => ({ label: c.you ? `${c.name} (you)` : c.name, note: c.following ? 'you follow' : (c.known ? null : 'not on Pubky search yet'), face: c, run: () => setView('person', c.id) })), ...(more > 0 ? [{ title: `and ${more} more on Pubky` }] : [])]);
  // Tag colours as pubky.app draws them, so a label looks the same there and here: its
  // generateRandomColor and hexToRgba (pubky/pubky-app @7cb809a, src/libs/utils/utils.ts) ported as
  // they are, the hash that outgrows 32 bits and the mixed-case hex included (tools/tag-colour-check.js)
  const TAG_COLOURS = new Map([['bitcoin', '#FF9900'], ['synonym', '#FF6600'], ['bitkit', '#FF4400'], ['pubky', '#C8FF00'], ['blocktank', '#FFAE00'], ['tether', '#26A17B'], ['ai', '#00C8FF']]);
  const tagColour = (label) => {
    const s = String(label);
    if (TAG_COLOURS.has(s.toLowerCase())) return TAG_COLOURS.get(s.toLowerCase());
    const hash = Math.abs(Array.from(s).reduce((h, ch) => ch.charCodeAt(0) + ((h << 5) - h), 0));
    const byte = hash & 0xff; const hex = byte.toString(16).padStart(2, '0'); const n = hash % 6;
    // The two blue patterns turn teal while their changing channel is low
    if ((n === 3 || n === 4) && byte <= 85) { const cyan = (255 - Math.round(byte * 0.75)).toString(16).padStart(2, '0'); return n === 3 ? `#00${cyan}FF` : `#00FF${cyan}`; }
    return `#${[`FF00${hex}`, `FF${hex}00`, `${hex}FF00`, `${hex}00FF`, `00${hex}FF`, `00FF${hex}`][n]}`;
  };
  // A listener connects their own homeserver (personal.rs): one approval in Pubky Ring for their
  // bookmarks, collections and public tags folders, nothing else. Resolves true once the node holds it.
  const homeserverDialog = (lost) => new Promise((resolve) => {
    const d = document.createElement('dialog'); d.className = 'dialog';
    d.innerHTML = `<h2>${lost ? 'Approve this node again' : 'Connect your homeserver'}</h2><p class="muted">${lost ? 'Your homeserver no longer lets this node in (it was revoked in Pubky Ring, say). Approve it again to keep your bookmarks, collections, smart collections and tags there.' : 'Your bookmarks, collections, smart collections and tags are kept on your own homeserver, not the node’s. Approve this node once in Pubky Ring, for those folders only. Tags are public.'}</p><div id="hsbody"><p class="loginwait"><span class="spin" aria-hidden="true"></span>Starting…</p></div><div class="dialog-actions"><button class="btn ghost" data-hsclose>Not now</button></div>`;
    document.body.appendChild(d);
    let timer = null; let ended = false;
    const tr = { open: () => d.open, close: (fromBack) => done(fromBack) };
    const done = (fromBack, ok) => { ended = true; clearTimeout(timer); const k = transients.indexOf(tr); if (k >= 0) transients.splice(k, 1); if (d.open) { if (d.close) d.close(); else d.removeAttribute('open'); } d.remove(); if (fromBack !== true) popTransient(); resolve(!!ok); };
    transients.push(tr); pushTransient();
    $('[data-hsclose]', d).onclick = () => done();
    d.addEventListener('cancel', (e) => { e.preventDefault(); done(); });
    d.addEventListener('keydown', heldKey);
    const body = $('#hsbody', d);
    const setBody = (html) => {
      const had = keyedLast && body.contains(document.activeElement);
      body.innerHTML = html;
      const againBtn = $('[data-hsagain]', body);
      if (againBtn) againBtn.onclick = start;
      if (had && lostFocus()) { const to = $('.qrbox .btn', body) || againBtn; if (to) to.focus({ preventScroll: true }); }
    };
    const start = async () => {
      const asked = Date.now(); let why = '';
      try {
        const f = await api('POST', '/me/homeserver/connect');
        if (ended) return;
        setBody(`<div class="notice qrbox">${f.qr_svg ? `<div class="qr" role="img" aria-label="QR code to scan with Pubky Ring">${f.qr_svg}</div>` : ''}<div><p>Scan with Pubky Ring, or open the link on this device and approve.</p><a class="btn primary lineact" href="${esc(ringOpenUrl(f.url))}">Open in Pubky Ring</a></div></div>`);
        const poll = async () => {
          if (ended) return;
          let p; try { p = await api('GET', `/me/homeserver/connect/poll?id=${encodeURIComponent(f.id)}`); } catch (e) { why = e.status === 502 ? e.message : why; timer = setTimeout(poll, 3000); return; } // (a failed approval is said once, then it has ended)
          if (ended) return;
          if (p.state === 'pending') { why = ''; timer = setTimeout(poll, 2000); return; }
          if (p.state === 'ok') { state.followedCache = null; state.followedUnchecked = 0; state.followedReq = null; state.followedGen = (state.followedGen || 0) + 1; state.smartNeedsConnect = false; toast('Your homeserver is connected: your bookmarks, collections, smart collections and tags are kept there'); done(false, true); return; }
          if (p.state === 'denied') { setBody(`<p class="notice warn" role="alert">Not kept: ${esc(p.reason || 'Pubky Ring didn’t approve it')}. Approve it with your own identity, for every folder it asks.</p><button class="btn sm again" type="button" data-hsagain>Try again</button>`); return; }
          // (ended long before its 10 minutes: asked again in another tab, or the node started again. Asking by
          // itself here would end that tab's request, and that tab this one's, for as long as both are open)
          if (why || Date.now() - asked < 9 * 60 * 1000) { setBody(`<p class="muted">${why ? `Not kept: ${esc(why)}` : 'This request has ended. You may have started another one in a second window.'}</p><button class="btn sm again" type="button" data-hsagain>Try again</button>`); return; }
          start(); // the approval expired: a fresh one
        };
        timer = setTimeout(poll, 2000);
      } catch (e) {
        if (ended) return;
        setBody(`<p class="muted">Can’t start it: ${esc(e.message)}</p><button class="btn sm again" type="button" data-hsagain>Try again</button>`);
      }
    };
    const h = $('h2', d); if (h) h.tabIndex = -1;
    nameDialog(d); if (d.showModal) d.showModal(); else d.setAttribute('open', '');
    if (h) h.focus();
    start();
  });
  const tagRgba = (hex, a) => { const [r, g, b] = hex.match(/\w\w/g).map((x) => parseInt(x, 16)); return `rgba(${r}, ${g}, ${b}, ${a})`; };
  // One tag chip wherever tags show (pubky.app's PostTag): the label in its colour, no "#", how
  // many people used it (`1 (3)` across item and link, or `2` alone), your own with a border,
  // suggested labels dashed without fill.
  const tagChip = (label, { count, own, suggested = false, ariaLabel = '', attrs = '', title, del, extra = '' } = {}) => {
    const c = tagColour(label);
    const style = suggested
      ? `--tag-bg:${tagRgba(c, 0.2)};--tag-line:${tagRgba(c, 0.6)}`
      : `--tag-bg:${tagRgba(c, 0.3)};--tag-line:${tagRgba(c, 0.5)}`;
    const al = ariaLabel ? ` aria-label="${esc(ariaLabel)}"` : '';
    const extraCls = suggested ? 'ptag-sugg' : (own ? 'own' : '');
    const body = `<span class="ptag-l">${esc(label)}</span>${!suggested && count ? `<span class="ptag-n">${esc(String(count))}</span>` : ''}`;
    if (!del) return `<button type="button" class="ptag ${extraCls}" style="${style}" ${attrs}${al} title="${esc(title || label)}">${body}</button>`;
    return `<span class="ptag ${own ? 'own' : ''}" style="${style}"><button type="button" class="chiplink" ${attrs}${al} title="${esc(title || label)}">${body}</button>${extra}<button type="button" class="chipx" ${del} aria-label="Remove ${esc(label)}" title="Remove">×</button></span>`;
  };
  const tagCountText = ({ count = 0, linkCount = 0, twoIdentities = false } = {}) => {
    if (twoIdentities) return linkCount > 0 ? `${count} (${linkCount})` : count ? `${count}` : '';
    const n = count || linkCount;
    return n ? `${n}` : '';
  };
  const tagCountAria = (label, { count = 0, linkCount = 0, twoIdentities = false, kind = 'song', linkName = 'source', own = false, ownSong = false, ownLink = false, onlyLink = false, suggested = false } = {}) => {
    if (suggested) return `${label}, genre or style`;
    const parts = [label];
    if (twoIdentities) {
      parts.push(`${count} on this ${kind}`);
      if (linkCount > 0) parts.push(`${linkCount} on the ${linkName} link`);
      if (ownSong && ownLink) parts.push('your tag on both');
      else if (ownSong) parts.push('your tag');
      else if (ownLink) parts.push(`your tag on the ${linkName} link`);
    } else if (onlyLink) {
      parts.push(`${linkCount || count} on the ${linkName} link`);
      if (own) parts.push('your tag');
    } else {
      const n = count || linkCount;
      if (kind) parts.push(`${n} on this ${kind}`);
      else parts.push(`${n} ${n === 1 ? 'person' : 'people'}`);
      if (own) parts.push('your tag');
    }
    return parts.join(', ');
  };
  // Long press or context menu (right-click / Shift+F10) on any small-view tag opens the tag sheet.
  const bindTagLongPress = (box, onOpen) => {
    if (!box || box.dataset.lpBound) return;
    box.dataset.lpBound = '1';
    let timer = null; let sx = 0; let sy = 0; let firedAt = 0;
    const clear = () => { clearTimeout(timer); timer = null; };
    const labelOf = (t) => {
      const el = t && t.closest ? t.closest('[data-htag-chip],.ptag[data-htag-sugg],[data-np-tag],[data-pltag-open],[data-shtag-open],[data-tag-open]') : null;
      return el ? (el.dataset.htagChip || el.dataset.htagSugg || el.dataset.npTag || el.dataset.pltagOpen || el.dataset.shtagOpen || el.dataset.tagOpen || null) : null;
    };
    const anchorOf = (t) => (t && t.closest ? t.closest('button.ptag') : null) || box;
    box.addEventListener('pointerdown', (e) => {
      firedAt = 0;
      if (e.button && e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('input, textarea, .ptag-add, .ptag-more')) return;
      clear();
      sx = e.clientX; sy = e.clientY;
      const anchor = anchorOf(e.target);
      const focusLabel = labelOf(e.target);
      timer = setTimeout(() => {
        timer = null;
        firedAt = Date.now();
        onOpen(focusLabel, anchor);
      }, 520);
    });
    box.addEventListener('pointermove', (e) => {
      if (!timer) return;
      if (Math.hypot(e.clientX - sx, e.clientY - sy) > 10) clear();
    }, { passive: true });
    ['pointerup', 'pointercancel'].forEach((ev) => box.addEventListener(ev, clear));
    box.addEventListener('click', (e) => {
      if (Date.now() - firedAt < 450) { e.preventDefault(); e.stopImmediatePropagation(); firedAt = 0; }
    }, true);
    box.addEventListener('contextmenu', (e) => {
      if (e.target && e.target.closest && e.target.closest('input, textarea')) return;
      e.preventDefault();
      clear();
      onOpen(labelOf(e.target), anchorOf(e.target));
    });
  };
  const tagDatalistHtml = (hereLabels, ownLabels) => newTagsOnly(
    { mine: [...new Set([...hereLabels, ...(tagLabels.mine || [])])].map((label) => ({ label })) },
    ownLabels,
  ).mine.slice(0, 200).map(({ label: l }) => `<option value="${esc(l)}"></option>`).join('');
  // Full tag sheet: everything removed from the small view (identity headings, who tagged each,
  // remove, move between identities, add, and open each tag's /tag/<label> page).
  const openTagSheet = ({ title = '', kind = 'song', linkName = 'source', groups = [], suggested = [], canEdit = false, readOnlyCounts = false, focusLabel = null, returnFocus = null, fallbackFocus = null, isLive = null, onMutate = null } = {}) => {
    const active = groups.filter((g) => !(g.pub && g.pub.unknown));
    const openGen = navGen;
    const sameCtx = () => (typeof isLive === 'function' ? isLive() : openGen === navGen);
    const d = document.createElement('dialog');
    d.className = 'dialog tagdialog tagsheet';
    d.innerHTML = `<div class="tagdlg-head"><h2>Tags${title ? ` · ${esc(title)}` : ''}</h2><button type="button" class="icon-btn" id="tsheetclose" aria-label="Close" title="Close">${icon('close')}</button></div><div class="tsheet-body" id="tsheetbody"></div>`;
    document.body.appendChild(d);
    const prevFocus = returnFocus || document.activeElement;
    let closed = false;
    let mutated = false;
    const tr = { open: () => d.open, close: (fromBack) => close(fromBack) };
    const close = (fromBack, keepFocus = false) => {
      if (closed) return;
      closed = true;
      const k = transients.indexOf(tr);
      if (k >= 0) transients.splice(k, 1);
      if (d.open) { if (d.close) d.close(); else d.removeAttribute('open'); }
      d.remove();
      if (fromBack !== true) popTransient();
      if (!keepFocus && lostFocus() && sameCtx()) {
        const to = (prevFocus && prevFocus.isConnected && prevFocus)
          || (mutated && typeof fallbackFocus === 'function' && fallbackFocus())
          || (typeof returnFocus === 'function' && returnFocus())
          || null;
        if (to && to.focus) to.focus({ preventScroll: true });
      }
    };
    transients.push(tr); pushTransient();
    $('#tsheetclose', d).onclick = () => close(false);
    d.addEventListener('cancel', (e) => { e.preventDefault(); close(false); });
    d.addEventListener('click', (e) => { if (e.target === d) close(false); });
    d.addEventListener('keydown', heldKey);
    const body = $('#tsheetbody', d);
    const openWho = new Set();
    const drafts = new Map();
    const groupOf = (sc) => active.find((g) => g.scope === sc);
    const mutateLocal = (g, label, on, uri = '') => {
      if (!g) return;
      if (Array.isArray(g.own)) {
        if (on && !g.own.some((t) => t.label === label)) g.own.push({ label, uri: uri || (g.ref && g.ref.uri) || '', synced: true });
        if (!on) g.own = g.own.filter((t) => t.label !== label);
      }
      if (g.pub && Array.isArray(g.pub.tags)) {
        const idx = g.pub.tags.findIndex(([l]) => l === label);
        if (on) {
          if (idx >= 0) g.pub.tags[idx][1] += 1;
          else g.pub.tags.push([label, 1]);
        } else if (idx >= 0) {
          g.pub.tags[idx][1] = Math.max(0, g.pub.tags[idx][1] - 1);
          if (g.pub.tags[idx][1] === 0) g.pub.tags.splice(idx, 1);
        }
      }
    };
    const showSheetAdd = (g, lbl) => {
      const listEl = $(`.tsheet-sec[data-tsheet-sec="${CSS.escape(g.scope)}"] .tsheet-list`, body);
      if (!listEl) return () => {};
      const clean = cleanTag(lbl);
      const wasItem = [...listEl.children].find((x) => x.classList.contains('tsheet-item') && (x.dataset.label === lbl || cleanTag(x.dataset.label) === clean)) || null;
      const noneP = !wasItem ? $('p.muted.small', listEl) : null;
      const c = tagColour(clean || lbl);
      const style = `--tag-bg:${tagRgba(c, 0.3)};--tag-line:${tagRgba(c, 0.5)}`;
      if (wasItem) {
        const chip = $('[data-tsheet-open]', wasItem);
        const addB = $('[data-tsheet-add]', wasItem);
        const nEl = chip && $('.ptag-n', chip);
        const wasCount = nEl ? nEl.textContent : '';
        const wasOwn = chip && chip.classList.contains('own');
        const wasAdding = chip && chip.hasAttribute('data-tsheet-adding');
        const wasAddDis = addB && addB.getAttribute('aria-disabled');
        if (chip) {
          chip.classList.add('own');
          if (!wasOwn) {
            if (nEl) nEl.textContent = String((Number(wasCount) || 0) + 1);
            else if (!readOnlyCounts) chip.insertAdjacentHTML('beforeend', '<span class="ptag-n">1</span>');
          }
          chip.removeAttribute('data-tsheet-open');
          chip.setAttribute('data-tsheet-adding', lbl);
        }
        // Keep Add visible and focused while busy() shows progress; mark aria-disabled when triggered from form/sugg
        if (addB && !wasAddDis) addB.setAttribute('aria-disabled', 'true');
        return () => {
          if (!wasItem.isConnected) return;
          if (chip) {
            if (!wasOwn) chip.classList.remove('own');
            if (!wasAdding) { chip.removeAttribute('data-tsheet-adding'); chip.setAttribute('data-tsheet-open', lbl); }
            const curN = $('.ptag-n', chip);
            if (!wasOwn) { if (wasCount && curN) curN.textContent = wasCount; else if (!wasCount && curN) curN.remove(); }
          }
          if (addB && addB.isConnected && !wasAddDis && !addB.classList.contains('is-busy')) addB.removeAttribute('aria-disabled');
        };
      }
      const itemEl = document.createElement('div');
      itemEl.className = 'tsheet-item'; itemEl.dataset.label = clean || lbl;
      itemEl.innerHTML = `<div class="tsheet-row"><button type="button" class="ptag own" data-tsheet-adding="${esc(clean || lbl)}" style="${style}" title="Open #${esc(clean || lbl)}"><span class="ptag-l">${esc(clean || lbl)}</span>${!readOnlyCounts ? '<span class="ptag-n">1</span>' : ''}</button></div>`;
      $('[data-tsheet-adding]', itemEl).onclick = () => { close(false, true); setView('tag', clean || lbl); };
      if (noneP) noneP.hidden = true;
      listEl.append(itemEl);
      return () => { if (itemEl.isConnected) itemEl.remove(); if (noneP && noneP.isConnected) noneP.hidden = false; };
    };
    const drawSheet = (wantFocusSel = null) => {
      if (closed || !body.isConnected) return;
      let keepAt = null;
      if (!wantFocusSel && body.contains(document.activeElement)) {
        const ae = document.activeElement;
        if (ae.dataset.tsheetIn) keepAt = { sel: `[data-tsheet-in="${CSS.escape(ae.dataset.tsheetIn)}"]`, caret: [ae.selectionStart, ae.selectionEnd, ae.selectionDirection || 'none'] };
        else if (ae.dataset.tsheetDel) keepAt = { sel: `[data-tsheet-del="${CSS.escape(ae.dataset.tsheetDel)}"][data-label="${CSS.escape(ae.dataset.label)}"]` };
        else if (ae.dataset.tsheetMove) keepAt = { sel: `[data-tsheet-move="${CSS.escape(ae.dataset.tsheetMove)}"][data-label="${CSS.escape(ae.dataset.label)}"]` };
        else if (ae.dataset.tsheetAdd) keepAt = { sel: `[data-tsheet-add="${CSS.escape(ae.dataset.tsheetAdd)}"][data-label="${CSS.escape(ae.dataset.label)}"]` };
        else if (ae.dataset.tsheetFaces) keepAt = { sel: `[data-tsheet-faces="${CSS.escape(ae.dataset.tsheetFaces)}"][data-label="${CSS.escape(ae.dataset.label)}"]` };
        else if (ae.dataset.tsheetOpen) keepAt = { sel: `[data-tsheet-open="${CSS.escape(ae.dataset.tsheetOpen)}"]` };
        else if (ae.dataset.tsheetAdding) keepAt = { sel: `[data-tsheet-open="${CSS.escape(ae.dataset.tsheetAdding)}"], [data-tsheet-adding="${CSS.escape(ae.dataset.tsheetAdding)}"]` };
        else if (ae.dataset.tsheetSugg) keepAt = { sel: `[data-tsheet-sugg="${CSS.escape(ae.dataset.tsheetSugg)}"]` };
        else if (ae.dataset.tsheetPerson) keepAt = { sel: `[data-tsheet-person="${CSS.escape(ae.dataset.tsheetPerson)}"]` };
      }
      const existing = new Set(active.flatMap((g) => [...((g.pub && g.pub.tags) || []).map(([l]) => cleanTag(l)), ...ownNow(g).map((t) => cleanTag(t.label))]).filter(Boolean));
      const extraSugg = [];
      const seenS = new Set(existing);
      for (const s of (suggested || [])) {
        const l = s && s.label ? s.label : (typeof s === 'string' ? s : '');
        const k = cleanTag(l);
        if (k && !seenS.has(k)) { seenS.add(k); extraSugg.push(l); }
      }
      const songSeed = active.find((g) => g.scope === 'song') || active[0] || null;
      const primary = canEdit && songSeed && !!songSeed.own && !!songSeed.ref && !songSeed.unread ? songSeed : null;
      const secs = active.map((g) => {
        const pub = g.pub || { state: 'none', tags: [], faces: {} };
        const sh = heroOwnTags(g, { groups: active });
        const counts = new Map(); const disp = new Map(); const rawPub = new Map(); const mine = new Map();
        const orderKeys = [];
        const addKey = (raw) => {
          const s = String(raw || '').trim().replace(/^#+/, '');
          const k = cleanTag(s);
          if (!k) return '';
          if (!disp.has(k)) { disp.set(k, s); orderKeys.push(k); }
          else if (disp.get(k) !== k && s === k) disp.set(k, s);
          return k;
        };
        for (const pair of sh.pub) { const k = addKey(pair && pair[0]); if (k) { counts.set(k, Math.max(counts.get(k) || 0, Number(pair[1]) || 0)); if (!rawPub.has(k)) rawPub.set(k, pair[0]); } }
        for (const t of sh.own) { const k = addKey(t && t.label); if (k && !mine.has(k)) mine.set(k, t); }
        const edit = canEdit && !!g.own && !!g.ref && !g.unread;
        const other = active.find((x) => x !== g);
        const otherOwn = other ? ownNow(other) : [];
        const moves = edit && other && !!other.own && !!other.ref && !other.unread;
        const list = orderKeys
          .map((k, i) => ({ label: disp.get(k) || k, raw: rawPub.get(k) || disp.get(k) || k, count: Math.max(counts.get(k) || 0, mine.has(k) ? 1 : 0), own: mine.get(k), i }))
          .sort((a, b) => b.count - a.count || a.i - b.i);
        const rows = list.length ? list.map((t) => {
          const ids = facesOf(pub, t.raw).length ? facesOf(pub, t.raw) : facesOf(pub, t.label);
          const cards = ids.map(cardOf);
          const wk = `${g.scope}|${t.label}`;
          const c = tagColour(t.label);
          const style = `--tag-bg:${tagRgba(c, 0.3)};--tag-line:${tagRgba(c, 0.5)}`;
          const total = Math.max(t.count, ids.length);
          const saving = tagAdding(t.own);
          const focusCls = focusLabel && cleanTag(focusLabel) === cleanTag(t.label) ? ' focus' : '';
          const chipBtn = `<button type="button" class="ptag ${t.own ? 'own' : ''}" data-tsheet-${saving ? 'adding' : 'open'}="${esc(t.label)}" style="${style}" title="Open #${esc(t.label)}"><span class="ptag-l">${esc(t.label)}</span>${!readOnlyCounts && t.count ? `<span class="ptag-n">${t.count}</span>` : ''}</button>`;
          const facesBtn = ids.length ? `<button type="button" class="faces tagfaces" data-tsheet-faces="${esc(g.scope)}" data-label="${esc(t.label)}" aria-expanded="${openWho.has(wk) ? 'true' : 'false'}" aria-label="Who tagged ${esc(t.label)}" title="Who tagged ${esc(t.label)}">${tagFaces(cards, total)}</button>` : '';
          const addBtn = edit && !t.own ? `<button type="button" class="btn sm ghost" data-tsheet-add="${esc(g.scope)}" data-label="${esc(t.label)}" aria-label="Add your #${esc(t.label)} tag ${esc(lower1(g.name))}">Add</button>` : '';
          const moveBtn = edit && t.own && !t.own.add && moves && !otherOwn.some((x) => sameTag(x, t.own)) ? `<button type="button" class="icon-btn" data-tsheet-move="${esc(g.scope)}" data-label="${esc(t.label)}" aria-label="Move ${esc(t.label)} ${esc(lower1(other.name))}" title="${g.scope === 'link' ? `Move to this ${esc(kind)}` : `Move to the ${esc(linkName)} link`}">${icon(g.scope === 'link' ? 'compass' : 'disc')}</button>` : '';
          const delBtn = edit && t.own && !saving ? `<button type="button" class="icon-btn" data-tsheet-del="${esc(g.scope)}" data-label="${esc(t.label)}" aria-label="Remove ${esc(t.label)} ${esc(lower1(g.name))}" title="Remove">${icon('close')}</button>` : '';
          const whoDrawer = openWho.has(wk) && ids.length
            ? `<div class="tsheet-who">${cards.map((p) => `<button type="button" class="btn sm ghost tsheet-person" data-tsheet-person="${esc(p.id)}">${face(p, 'sm')}<span>${esc(p.you ? `${p.name} (you)` : p.name)}</span></button>`).join('')}${total > cards.length ? `<span class="muted small">and ${total - cards.length} more on Pubky</span>` : ''}</div>`
            : '';
          return `<div class="tsheet-item${focusCls}" data-label="${esc(t.label)}"><div class="tsheet-row">${chipBtn}${facesBtn}<span class="tsheet-acts">${addBtn}${moveBtn}${delBtn}</span></div>${whoDrawer}</div>`;
        }).join('') : `<p class="muted small">${g.unread ? 'Your tags didn’t load.' : 'No tags here yet.'}</p>`;
        const form = edit ? `<form class="tsheet-form" data-tsheet-form="${esc(g.scope)}"><input class="input" data-tsheet-in="${esc(g.scope)}" list="tsheetsugg-${esc(g.scope)}" value="${esc(drafts.get(g.scope) || '')}" maxlength="20" autocomplete="off" enterkeyhint="done" placeholder="Add a tag ${esc(lower1(g.name))}…" aria-label="Add a tag ${esc(lower1(g.name))}"><button class="btn sm primary" type="submit">Add</button></form>` : '';
        const badge = g.scope === 'link' ? svcBadge(String(linkName).toLowerCase()) : '';
        return `<section class="tsheet-sec" data-tsheet-sec="${esc(g.scope)}"><h3 class="tsheet-head">${badge}${esc(g.name)}</h3><div class="tsheet-list">${rows}</div>${form}</section>`;
      }).join('');
      const hereLabels = active.flatMap((x) => [...((x.pub && x.pub.tags) || []).map(([l]) => l), ...ownNow(x).map((t) => t.label)]);
      const listsHtml = active.filter((g) => canEdit && !!g.own && !!g.ref && !g.unread)
        .map((g) => `<datalist id="tsheetsugg-${esc(g.scope)}">${tagDatalistHtml(hereLabels, ownNow(g).filter((t) => !tagAdding(t)).map((t) => t.label))}</datalist>`)
        .join('');
      const suggSec = extraSugg.length
        ? `<section class="tsheet-sec"><h3 class="tsheet-head">Genres & styles</h3><div class="chips">${extraSugg.map((l) => tagChip(l, { suggested: true, ariaLabel: tagCountAria(l, { suggested: true }), attrs: `data-tsheet-sugg="${esc(l)}"`, title: primary ? `Add #${l}` : `Open #${l}` })).join('')}</div></section>`
        : '';
      body.innerHTML = `${secs}${suggSec}${listsHtml}`;
      if (canEdit && !tagLabels.mine) {
        api('GET', '/tags').then((r) => {
          tagLabels.mine = [...new Set(((r && r.tags) || []).map((t) => t.label))];
          if (closed || !body.isConnected) return;
          active.forEach((g) => {
            const dl = $(`#tsheetsugg-${CSS.escape(g.scope)}`, body);
            if (dl) dl.innerHTML = tagDatalistHtml(hereLabels, ownNow(g).filter((t) => !tagAdding(t)).map((t) => t.label));
          });
        }).catch(() => {});
      }
      $$('[data-tsheet-open], [data-tsheet-adding]', body).forEach((b) => { b.onclick = () => { const l = b.dataset.tsheetOpen || b.dataset.tsheetAdding; close(false, true); setView('tag', l); }; });
      $$('[data-tsheet-faces]', body).forEach((b) => { b.onclick = () => { const k = `${b.dataset.tsheetFaces}|${b.dataset.label}`; if (openWho.has(k)) openWho.delete(k); else openWho.add(k); drawSheet(`[data-tsheet-faces="${CSS.escape(b.dataset.tsheetFaces)}"][data-label="${CSS.escape(b.dataset.label)}"]`); }; });
      $$('[data-tsheet-person]', body).forEach((b) => { b.onclick = () => { const id = b.dataset.tsheetPerson; close(false, true); setView('person', id); }; });
      $$('[data-tsheet-in]', body).forEach((inp) => {
        inp.oninput = () => drafts.set(inp.dataset.tsheetIn, inp.value);
        inp.onkeydown = (e) => { if (e.key === 'Enter' && (e.repeat || e.isComposing || e.keyCode === 229)) e.preventDefault(); };
      });
      const runEdit = async (el, ev, fn, nextFocus) => {
        if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return undefined;
        let ok = true;
        try {
          await busy(el, () => Promise.resolve(fn()), ev);
          mutated = true;
        } catch (er) {
          toast((er && er.message) || 'Could not update tag', 'error');
          ok = false;
        }
        if (ok) drawSheet(nextFocus);
        else if (!closed && !el.isConnected) {
          drawSheet(
            el.dataset.tsheetAdd ? `[data-tsheet-add="${CSS.escape(el.dataset.tsheetAdd)}"][data-label="${CSS.escape(el.dataset.label)}"]`
              : el.dataset.tsheetSugg ? `[data-tsheet-sugg="${CSS.escape(el.dataset.tsheetSugg)}"]`
                : null,
          );
        }
        return ok;
      };
      const putSheetTag = async (g, lbl, extraFn) => {
        const saved = api('PUT', '/tags', { ...g.ref, label: lbl });
        const takeOut = showSheetAdd(g, lbl);
        let r;
        try { r = await saved; } catch (er) { takeOut(); throw er; }
        const targetG = (r && r.uri && active.find((x) => x.ref && x.ref.uri === r.uri)) || g;
        if (extraFn) extraFn(targetG, r);
        else mutateLocal(targetG, lbl, true, r && r.uri);
        return targetG;
      };
      $$('[data-tsheet-form]', body).forEach((f) => {
        const sc = f.dataset.tsheetForm;
        f.onsubmit = (e) => {
          e.preventDefault();
          const inp = $('[data-tsheet-in]', f); const btn = $('button[type="submit"]', f);
          const lbl = cleanTag(inp && inp.value); if (!lbl) { toast('Enter a tag', 'error'); if (inp) inp.focus(); return undefined; }
          const g = groupOf(sc); if (!g || !g.ref) return undefined;
          return runEdit(btn, e, async () => {
            await putSheetTag(g, lbl);
            drafts.set(sc, '');
            markTagNoticeSeen(); invalidateTagCaches(); forgetHeroPub();
            toast(`Tagged #${lbl}`);
            if (onMutate) await onMutate();
          }, `[data-tsheet-in="${CSS.escape(sc)}"]`);
        };
      });
      $$('[data-tsheet-add]', body).forEach((b) => {
        b.onclick = (e) => {
          const g = groupOf(b.dataset.tsheetAdd); const lbl = b.dataset.label;
          if (!g || !g.ref) return undefined;
          return runEdit(b, e, async () => {
            const targetG = await putSheetTag(g, lbl);
            markTagNoticeSeen(); invalidateTagCaches(); forgetHeroPub();
            toast(`Tagged #${lbl}`);
            if (onMutate) await onMutate();
          }, (root) => $(`[data-tsheet-del][data-label="${CSS.escape(lbl)}"]`, root) || $('#tsheetclose', d));
        };
      });
      $$('[data-tsheet-sugg]', body).forEach((b) => {
        b.onclick = (e) => {
          const lbl = cleanTag(b.dataset.tsheetSugg);
          if (!lbl) return undefined;
          if (!canEdit) { close(false, true); setView('tag', lbl); return undefined; }
          if (!primary) { toast('Your tags didn’t load yet', 'error'); return undefined; }
          return runEdit(b, e, async () => {
            await putSheetTag(primary, lbl);
            markTagNoticeSeen(); invalidateTagCaches(); forgetHeroPub();
            toast(`Tagged #${lbl}`, '', {
              label: 'Undo',
              run: async (had) => {
                await api('DELETE', `/tags?${qsOf({ ...primary.ref, label: lbl })}`);
                invalidateTagCaches(); forgetHeroPub();
                if (!closed && d.open) {
                  mutateLocal(primary, lbl, false);
                  drawSheet(had && lostFocus() ? () => $(`[data-tsheet-sugg="${CSS.escape(lbl)}"]`, body) || $('#tsheetclose', d) : null);
                }
                if (onMutate && (!closed || sameCtx())) await onMutate();
                if (had && (closed || !d.open) && sameCtx() && lostFocus() && !document.querySelector('dialog[open]')) {
                  const backEl = typeof fallbackFocus === 'function' ? fallbackFocus(lbl) : null;
                  if (backEl) backEl.focus({ preventScroll: true });
                }
              },
            });
            if (onMutate) await onMutate();
          }, `[data-tsheet-del="${CSS.escape(primary.scope)}"][data-label="${CSS.escape(lbl)}"]`);
        };
      });
      $$('[data-tsheet-del]', body).forEach((b) => {
        b.onclick = (e) => {
          const g = groupOf(b.dataset.tsheetDel); const lbl = b.dataset.label;
          if (!g || !g.ref) return undefined;
          const delLbl = (Array.isArray(g.own) && g.own.find((t) => cleanTag(t.label) === cleanTag(lbl))?.label) || lbl;
          const idx = Math.max(0, $$(`[data-tsheet-del="${CSS.escape(g.scope)}"]`, body).indexOf(b));
          return runEdit(b, e, async () => {
            await api('DELETE', `/tags?${qsOf({ ...g.ref, label: delLbl })}`);
            invalidateTagCaches(); forgetHeroPub();
            mutateLocal(g, delLbl, false);
            toast(`Removed #${lbl}`);
            if (onMutate) await onMutate();
          }, (root) => {
            const rest = $$(`[data-tsheet-del="${CSS.escape(g.scope)}"]`, root);
            return rest[Math.min(idx, rest.length - 1)] || $(`[data-tsheet-in="${CSS.escape(g.scope)}"]`, root);
          });
        };
      });
      $$('[data-tsheet-move]', body).forEach((b) => {
        b.onclick = (e) => {
          const g = groupOf(b.dataset.tsheetMove); const to = active.find((x) => x !== g); const lbl = b.dataset.label;
          if (!g || !to || !g.ref || !to.ref) return undefined;
          const rawLbl = (Array.isArray(g.own) && g.own.find((t) => cleanTag(t.label) === cleanTag(lbl))?.label) || lbl;
          const idx = Math.max(0, $$(`[data-tsheet-move="${CSS.escape(g.scope)}"]`, body).indexOf(b));
          return runEdit(b, e, async () => {
            await api('PUT', '/tags', { ...to.ref, label: cleanTag(lbl) || lbl });
            const now = await api('GET', `/tags?${qsOf(to.ref)}`); const there = (now.tags || []).find((t) => cleanTag(t.label) === cleanTag(lbl));
            if (!there || (isListener() && !there.synced)) {
              toast(`${lbl} isn’t saved ${lower1(to.name)} yet, so it stays here too. Try again in a moment.`, 'error');
            } else if (there.uri && to.ref.uri && there.uri !== to.ref.uri) {
              toast(`The ${linkName} link is this same ${kind}: ${lbl} is on both`);
              mutateLocal(to, there.label || lbl, true, there.uri);
            } else {
              await api('DELETE', `/tags?${qsOf({ ...g.ref, exact: 1, label: rawLbl })}`);
              mutateLocal(g, rawLbl, false); mutateLocal(to, (there && there.label) || lbl, true, (there && there.uri) || '');
              toast(`${lbl} is ${lower1(to.name)} now`);
            }
            invalidateTagCaches(); forgetHeroPub();
            if (onMutate) await onMutate();
          }, (root) => {
            const rest = $$(`[data-tsheet-move="${CSS.escape(g.scope)}"]`, root);
            return rest[Math.min(idx, rest.length - 1)]
              || $(`[data-tsheet-del="${CSS.escape(g.scope)}"]`, root)
              || $(`[data-tsheet-del="${CSS.escape(to.scope)}"][data-label="${CSS.escape(lbl)}"]`, root)
              || $(`[data-tsheet-in="${CSS.escape(g.scope)}"]`, root);
          });
        };
      });
      if (wantFocusSel) {
        const picked = typeof wantFocusSel === 'function' ? wantFocusSel(body) : $(wantFocusSel, body);
        const to = picked || $('#tsheetclose', d);
        if (to) to.focus({ preventScroll: true });
      } else if (keepAt) {
        const to = $(keepAt.sel, body);
        if (to) {
          to.focus({ preventScroll: true });
          if (keepAt.caret && to.value) { try { to.setSelectionRange(...keepAt.caret); } catch { /* non-selectable */ } }
        }
      }
    };
    const allIds = active.flatMap((g) => Object.values((g.pub && g.pub.faces) || {}).flat());
    if (allIds.length && !allIds.every((id) => profileCache.has(id))) {
      loadProfiles(allIds).then(() => { if (!closed) drawSheet(); }).catch(() => {});
    }
    nameDialog(d);
    if (d.showModal) d.showModal(); else d.setAttribute('open', '');
    drawSheet();
    const focusedRow = focusLabel ? $(`.tsheet-item[data-label="${CSS.escape(focusLabel)}"]`, body) : null;
    if (focusedRow) focusedRow.scrollIntoView({ block: 'nearest' });
    const h = $('h2', d);
    if (h) { h.tabIndex = -1; h.focus(); }
  };
  // Who used a label (pubky.app's TaggedItem): up to four faces, then "+N" for the rest
  const tagFaces = (cards, total) => { const shown = cards.slice(0, 4); return `${shown.map((c) => face(c, 'md')).join('')}${total > shown.length ? `<span class="face-more">+${total - shown.length}</span>` : ''}`; };
  // Your library › Node library › Cloud drives › Add a folder: browse the drive's folders, pick one.
  const driveFolderDialog = (provider, name) => new Promise((resolve) => {
    const d = document.createElement('dialog'); d.className = 'dialog';
    d.innerHTML = `<h2>A folder on ${esc(name)}</h2><p class="muted">Its songs join the library and play from the drive; nothing is copied.</p><div id="dfpath" class="muted small"></div><div id="dfbox" class="list compact picker"></div><p class="muted small" id="dfmsg"></p><div class="dialog-actions"><button class="btn primary" id="dfadd" disabled>Add this folder</button><button class="btn ghost" data-dfclose>Cancel</button></div>`;
    document.body.appendChild(d);
    const tr = { open: () => d.open, close: (fromBack) => done(fromBack) };
    const done = (fromBack, added) => { const k = transients.indexOf(tr); if (k >= 0) transients.splice(k, 1); if (d.open) { if (d.close) d.close(); else d.removeAttribute('open'); } d.remove(); if (fromBack !== true) popTransient(); resolve(added || null); };
    transients.push(tr); pushTransient();
    $('[data-dfclose]', d).onclick = () => done();
    d.addEventListener('cancel', (e) => { e.preventDefault(); done(); });
    d.addEventListener('keydown', heldKey);
    const trail = [{ id: 'root', name }];
    // The list is drawn as Add to playlist's (.picker). A folder row opens that folder in place, so
    // it ends in the right arrow of rows that go somewhere. The focus goes with you (it was lost
    // with the list while the drive reads): a folder just opened gives it to its first folder, or
    // to Add this folder when it has none; Back gives it to the folder you came out of. Only when
    // it was in the list, not when it went to Cancel meanwhile. The list scrolls to it only for
    // the keyboard: after a click or tap it starts at the top, with Back in view.
    let draws = 0; let keyed = false;
    d.addEventListener('keydown', () => { keyed = true; }, true);
    d.addEventListener('pointerdown', () => { keyed = false; }, true);
    const show = async (came, again) => {
      const here = trail[trail.length - 1]; const mine = ++draws; const box = $('#dfbox', d);
      const moved = trail.length > 1 || !!came || !!again;
      $('#dfpath', d).textContent = trail.map((t) => t.name).join(' › ');
      $('#dfadd', d).disabled = true; // (off during every read: on again once it works)
      box.innerHTML = '<p class="muted small"><span class="spin"></span> Reading the drive…</p>';
      const free = () => { const a = document.activeElement; return !a || a === document.body || a === d || box.contains(a); };
      // (Back stays when a folder can't be read, and Try again asks the drive again, so a folder
      // that fails isn't a dead end, the drive's top level included. Add this folder waits for a
      // read that worked: a folder the drive can't list can't be scanned either. The focus goes to
      // Back when you just opened it, to Try again when that failed again.)
      const up = trail.length > 1 ? '<button class="list-row" data-dfup>‹ Back</button>' : '';
      let to = null;
      try {
        const fs = await api('GET', `/library/drives/${provider}/folders?parent=${encodeURIComponent(here.id)}`);
        if (mine !== draws) return;
        $('#dfadd', d).disabled = trail.length < 2;
        box.innerHTML = up + (fs.length ? fs.map((f, k) => `<button class="list-row" data-dfopen="${k}"><span class="grow">${esc(f.name)}</span>${icon('chevron', 'ic right')}</button>`).join('') : '<p class="muted small">No folders inside.</p>');
        $$('[data-dfopen]', d).forEach((b) => b.onclick = () => { trail.push(fs[Number(b.dataset.dfopen)]); show(); });
        const k = came ? fs.findIndex((f) => f.id === came.id) : -1;
        to = $(`[data-dfopen="${Math.max(k, 0)}"]`, d) || $('#dfadd:not([disabled])', d) || $('[data-dfup]', d) || $('[data-dfclose]', d);
      } catch (e) {
        if (mine !== draws) return;
        box.innerHTML = `${up}<p class="muted small hfail" role="alert">${esc(e.message)} <button class="btn sm again" type="button" data-dfretry>Try again</button></p>`;
        $('#dfadd', d).disabled = true;
        $('[data-dfretry]', d).onclick = () => show(null, true);
        to = (!again && $('[data-dfup]', d)) || $('[data-dfretry]', d);
      }
      const back = $('[data-dfup]', d); if (back) back.onclick = () => { const left = trail.pop(); show(left); };
      if (moved && to && free()) { to.focus({ preventScroll: true }); if (keyed) to.scrollIntoView({ block: 'nearest' }); }
    };
    $('#dfadd', d).onclick = async () => {
      const here = trail[trail.length - 1];
      try { done(false, await api('POST', '/library/drives', { provider, folder_id: here.id, name: here.name })); } catch (e) { $('#dfmsg', d).textContent = e.message; }
    };
    const h = $('h2', d); if (h) h.tabIndex = -1;
    nameDialog(d); if (d.showModal) d.showModal(); else d.setAttribute('open', '');
    if (h) h.focus();
    show();
  });
  // Your library › Node library › Add a WebDAV share: the folder's address, user and password; the node
  // checks it, keeps it and scans it (POST /library/webdav).
  const webdavDialog = () => new Promise((resolve) => {
    const d = document.createElement('dialog'); d.className = 'dialog';
    d.innerHTML = `<h2>Add a WebDAV share</h2><p class="muted">A music folder on Nextcloud, ownCloud or a NAS. The node reads it over the network and plays from it; nothing is copied.</p>
      <label class="field"><span>Folder address</span><input class="input" id="wdurl" placeholder="https://cloud.example.org/remote.php/dav/files/me/Music/" autocomplete="off"></label>
      <label class="field"><span>User name</span><input class="input" id="wduser" autocomplete="username"></label>
      <label class="field"><span>Password or app password</span><input class="input" id="wdpass" type="password" autocomplete="current-password"></label>
      <label class="field"><span>Name (optional)</span><input class="input" id="wdname" placeholder="NAS"></label>
      <p class="muted small" id="wdmsg"></p><div class="dialog-actions"><button class="btn primary" id="wdadd">Add share</button><button class="btn ghost" data-wdclose>Cancel</button></div>`;
    document.body.appendChild(d);
    const tr = { open: () => d.open, close: (fromBack) => done(fromBack) };
    const done = (fromBack, added) => { const k = transients.indexOf(tr); if (k >= 0) transients.splice(k, 1); if (d.open) { if (d.close) d.close(); else d.removeAttribute('open'); } d.remove(); if (fromBack !== true) popTransient(); resolve(added || null); };
    transients.push(tr); pushTransient();
    $('[data-wdclose]', d).onclick = () => done();
    d.addEventListener('cancel', (e) => { e.preventDefault(); done(); });
    let saving = false;
    const fields = $$('input', d);
    $('#wdadd', d).onclick = async (ev) => {
      if (saving) return;
      saving = true;
      const b = ev.currentTarget;
      $('#wdmsg', d).innerHTML = '<span class="spin"></span> Checking the share…';
      let sh = null;
      const ok = await holdDialog(d, b, fields, async () => {
        try {
          sh = await api('POST', '/library/webdav', { url: $('#wdurl', d).value.trim(), user: $('#wduser', d).value.trim(), password: $('#wdpass', d).value, name: $('#wdname', d).value.trim() || undefined });
        } catch (e) {
          if (d.isConnected) { $('#wdmsg', d).textContent = e.message; if (lostFocus()) $('#wdurl', d).focus({ preventScroll: true }); } else toast(e.message, 'error');
          return false;
        }
      });
      saving = false;
      if (ok && d.isConnected) done(false, sh); else if (ok) toast(`${sh.name} added; scanning`); // (cancelled while it was checked)
    };
    showFieldDialog(d, $('#wdurl', d), { submit: () => { const b = $('#wdadd', d); if (b) b.click(); } });
  });
  // ---- An item page's tags, in its top card (TASK-tags-in-hero-pubky-design) ----
  // Each identity the page has is a group of its own: the item, whatever source plays it, and this
  // source's link (STEWARD-UX-INSTANCES 3). A group reads, adds, removes and counts on its own URI
  // only, and the people beside a label are that URI's for that label, never a page-wide lookup by
  // label. Others' tags first by how many used them, yours among them with a border; about two rows,
  // then "+N more" shows the rest in place.
  //   ht: { key, kind, groups: [{ scope, name, ref, own: [tag] | null, pub: { state, tags, faces } }],
  //         canEdit, note, match, open: Set of the groups shown whole }
  const qsOf = (r) => new URLSearchParams(Object.entries(r).map(([k, v]) => [k, String(v)])).toString();
  // "On the TIDAL link" inside a sentence: only its first letter goes small
  const lower1 = (t) => t.charAt(0).toLowerCase() + t.slice(1);
  // The people of one label, from a group's Pubky answer: only its own entries (a label named
  // "constructor" is a label, not something every object has)
  const facesOf = (pub, label) => { const f = pub && pub.faces; return f && Object.prototype.hasOwnProperty.call(f, label) && Array.isArray(f[label]) ? f[label] : []; };
  const cardOf = (id) => profileCache.get(id) || { id, name: shortKey(id), known: false };
  // Your tags of a group, with the ones being added. When the source's link is the page's own song for the node too, it
  // names the same tag (one address) for both: that is the song group's then, one chip for one person
  const ownNow = (g) => withTagAdds(g.ref, g.own) || []; // (without one refused since they were read)
  const sameTag = (a, b) => cleanTag(a.label) === cleanTag(b.label) && !!a.uri && a.uri === b.uri;
  const heroOwnTags = (g, ht) => {
    const own = ownNow(g); const pub = g.pub.tags || []; const song = g.scope === 'link' && ht.groups.find((x) => x.scope === 'song');
    if (!song || !song.own) return { own, pub };
    const songOwn = ownNow(song);
    const both = new Set(own.filter((t) => songOwn.some((x) => sameTag(x, t))).map((t) => cleanTag(t.label))); const me = state.me && (state.me.key || state.me.pubky);
    return { own: own.filter((t) => !both.has(cleanTag(t.label))), pub: pub.map(([l, n]) => [l, both.has(cleanTag(l)) && facesOf(g.pub, l).includes(me) ? n - 1 : n]).filter(([, n]) => n > 0) };
  };
  const heroPrimaryGroup = (ht) => ht.groups.find((g) => g.scope === 'song') || ht.groups[0] || null;
  const mergeHeroTags = (ht) => {
    const songGroup = ht.groups.find((g) => g.scope === 'song') || null;
    const linkGroup = ht.groups.find((g) => g.scope === 'link') || null;
    const songSh = songGroup ? heroOwnTags(songGroup, ht) : { own: [], pub: [] };
    const linkSh = linkGroup ? heroOwnTags(linkGroup, ht) : { own: [], pub: [] };
    const twoIdentities = !!(songGroup && linkGroup);
    const labels = new Map();
    const orderKeys = [];
    const normKey = (raw) => {
      const lbl = String(raw || '').trim().replace(/^#+/, '');
      const k = cleanTag(lbl);
      if (!k) return '';
      const cur = labels.get(k);
      if (!cur) { labels.set(k, lbl); orderKeys.push(k); }
      else if (cur !== k && lbl === k) labels.set(k, lbl);
      return k;
    };
    const fillGroup = (sh) => {
      const counts = new Map();
      const mine = new Map();
      for (const pair of sh.pub) {
        const k = normKey(pair && pair[0]);
        if (k) counts.set(k, Math.max(counts.get(k) || 0, Number(pair[1]) || 0));
      }
      for (const t of sh.own) {
        const k = normKey(t && t.label);
        if (k && !mine.has(k)) mine.set(k, t);
      }
      return { counts, mine };
    };
    const s = songGroup ? fillGroup(songSh) : { counts: new Map(), mine: new Map() };
    const l = linkGroup ? fillGroup(linkSh) : { counts: new Map(), mine: new Map() };
    const items = orderKeys.map((k, order) => {
      const ownSong = s.mine.get(k) || null;
      const ownLink = l.mine.get(k) || null;
      const songCount = songGroup ? Math.max(s.counts.get(k) || 0, ownSong ? 1 : 0) : 0;
      const linkCount = linkGroup ? Math.max(l.counts.get(k) || 0, ownLink ? 1 : 0) : 0;
      return {
        label: labels.get(k) || k,
        songCount,
        linkCount,
        ownSong,
        ownLink,
        own: !!(ownSong || ownLink),
        pending: !!((ownSong && ownSong.pending) || (ownLink && ownLink.pending)),
        order,
      };
    }).sort((a, b) => (b.songCount + b.linkCount) - (a.songCount + a.linkCount) || b.songCount - a.songCount || a.order - b.order);
    return { songGroup, linkGroup, twoIdentities, items };
  };
  // Collection / shared-collection tags (case-insensitive, "#" stripped, lowest-case text preferred; keeps the
  // raw own label so DELETE targets whatever string the homeserver stores).
  const mergeCollectionTags = (ownTags, pubTags) => {
    const byKey = new Map();
    const entries = [];
    const slot = (raw) => {
      const lbl = String(raw || '').trim().replace(/^#+/, '');
      const key = cleanTag(lbl);
      if (!key) return null;
      let e = byKey.get(key);
      if (!e) { e = { key, label: lbl, count: 0, own: null, i: entries.length }; byKey.set(key, e); entries.push(e); }
      else if (e.label !== key && lbl === key) e.label = lbl;
      return e;
    };
    for (const pair of (pubTags || [])) {
      const e = slot(pair && pair[0]);
      if (e) e.count = Math.max(e.count, Number(pair[1]) || 0);
    }
    for (const t of (ownTags || [])) {
      const e = slot(t && t.label);
      if (e) { if (!e.own) e.own = t; e.count = Math.max(e.count, 1); }
    }
    return entries.sort((a, b) => b.count - a.count || a.i - b.i);
  };
  const heroTagFlow = (ht, extraItems = '') => {
    const { songGroup, linkGroup, twoIdentities, items } = mergeHeroTags(ht);
    const primary = heroPrimaryGroup(ht);
    const edit = !!(ht.canEdit && primary && primary.own);
    const onlyLink = !songGroup && !!linkGroup;
    const chips = items.map((t) => {
      const count = twoIdentities
        ? tagCountText({ count: t.songCount, linkCount: t.linkCount, twoIdentities: true })
        : tagCountText({ count: t.songCount || t.linkCount });
      const aria = tagCountAria(t.label, {
        count: t.songCount, linkCount: t.linkCount, twoIdentities,
        kind: ht.kind, linkName: ht.linkName, own: t.own, ownSong: !!t.ownSong, ownLink: !!t.ownLink, onlyLink,
      });
      const tip = twoIdentities
        ? `${t.label} · ${t.songCount} on this ${ht.kind}${t.linkCount > 0 ? ` · ${t.linkCount} on the ${ht.linkName} link` : ''}`
        : `${t.own ? `Your tag${(t.ownSong || t.ownLink).synced ? '' : ', not pushed yet'}` : `${t.songCount || t.linkCount} ${(t.songCount || t.linkCount) === 1 ? 'person' : 'people'}`}`;
      const saving = !!((t.ownSong && tagAdding(t.ownSong)) || (t.ownLink && tagAdding(t.ownLink)));
      const just = !!(t.own && tagJustAdded(t.label));
      const chip = tagChip(t.label, {
        count, own: t.own, ariaLabel: aria, title: tip,
        attrs: `data-htag-${saving ? 'adding' : 'chip'}="${esc(t.label)}"${just ? ' data-just-added' : ''}${ht.canEdit && !saving ? ` aria-pressed="${t.own}"` : ''}`,
      });
      const wait = t.pending ? '<span class="muted small tag-wait" title="Published once this file is matched to a song">waits for a match</span>' : '';
      return `${chip}${wait}`;
    }).join('');
    const errGroup = ht.groups.find((g) => !g.pub.unknown && g.pub.state === 'error');
    const pubFailed = !!errGroup;
    const loading = !items.length && !extraItems && !pubFailed && ht.groups.some((g) => g.pub.state === 'loading');
    const unread = !!(ht.canEdit && ht.groups.some((g) => !g.own && g.unread));
    const status = pubFailed && !unread ? `<span class="muted small">Pubky tags didn't load</span><button type="button" class="btn sm" data-htag-pubretry="${errGroup.scope}" aria-label="Try again: Pubky tags ${esc(lower1(errGroup.name))}">Try again</button>`
      : loading ? '<span class="ptag tag-skel" aria-hidden="true"></span><span class="ptag tag-skel" aria-hidden="true"></span>'
      : chips || extraItems || unread ? ''
      : (ht.canEdit ? '<span class="muted small">No tags yet</span>' : '');
    const unreadGroup = ht.groups.find((g) => !g.own && g.unread);
    const mineFailed = unread && unreadGroup ? `<span class="muted small">${pubFailed ? 'Tags didn\'t load' : 'Your tags didn\'t load'}</span><button type="button" class="btn sm" data-htag-retry="${unreadGroup.scope}" aria-label="Try again: ${pubFailed ? '' : 'your '}tags ${esc(lower1(unreadGroup.name))}">Try again</button>` : '';
    const scope = primary ? primary.scope : 'song';
    const more = `<button type="button" class="ptag ptag-more" data-htag-more="${scope}" hidden></button>`;
    const add = edit ? `<button type="button" class="ptag ptag-add" data-htag-plus="${scope}" aria-label="Add a tag" title="Add a tag: public on your homeserver">${icon('plus')}</button>` : '';
    return `<div class="tgroup" data-tag-scope="${scope}" role="group" aria-label="Tags">${chips}${extraItems}${status}${mineFailed}${more}${add}</div>`;
  };
  // About two rows: chips that would start a third fold into "+N", which opens the full Tag sheet.
  const foldHeroTags = (box) => {
    const rows = (els) => { const tops = els.map((el) => el.getBoundingClientRect().top).sort((a, b) => a - b); return tops.filter((t, k) => k === 0 || t - tops[k - 1] > 8).length; };
    $$('.tgroup', box).forEach((gr) => {
      const more = $('[data-htag-more]', gr); if (!more) return;
      const items = $$(':scope > .ptag[data-htag-chip], :scope > .ptag[data-htag-adding], :scope > .ptag[data-htag-sugg]:not([data-tag-suppressed])', gr);
      items.forEach((it) => { it.hidden = false; if (it.nextElementSibling && it.nextElementSibling.classList.contains('tag-wait')) it.nextElementSibling.hidden = false; });
      more.hidden = true;
      const shown = () => [...items.filter((it) => !it.hidden), ...$$('[data-htag-more]:not([hidden]), [data-htag-plus]:not([hidden]), input[data-htag-add], .tag-hint, .tgroup > .muted.small:not(.tag-wait), [data-htag-retry], [data-htag-pubretry]', gr)].filter((el) => el.getClientRects().length);
      // (one just added stays in sight)
      let n = 0;
      for (let k = items.length - 1; k > 0 && rows(shown()) > 2; k--) {
        if (items[k].dataset.justAdded != null) continue;
        items[k].hidden = true;
        if (items[k].nextElementSibling && items[k].nextElementSibling.classList.contains('tag-wait')) items[k].nextElementSibling.hidden = true;
        more.hidden = false;
        more.textContent = `+${++n}`;
        more.setAttribute('aria-label', `${n} more tags, open tag sheet`);
      }
    });
  };
  // The chip of a tag at the tap, before the node has it: put in beside the others, so the box it was typed in stays.
  // Gives back how to take it out again when it is refused (a page drawn again meanwhile leaves it out by itself)
  const showHeroAdd = (box, ht, g, label) => {
    const gr = $('.tgroup', box); if (!gr || !gr.isConnected) return () => {};
    const clean = cleanTag(label);
    const made = document.createElement('div'); made.innerHTML = heroTagFlow(ht);
    const matchTag = (el, attr) => el && (el.dataset[attr] === label || cleanTag(el.dataset[attr]) === clean);
    const chip = [...made.firstElementChild.children].find((el) => el.hasAttribute('data-htag-adding') && matchTag(el, 'htagAdding'));
    if (!chip) return () => {};
    const kids = [...gr.children];
    const wasChip = kids.find((el) => el.hasAttribute('data-htag-chip') && matchTag(el, 'htagChip')) || null;
    const wasSugg = !wasChip ? (kids.find((el) => el.classList.contains('ptag') && el.hasAttribute('data-htag-sugg') && matchTag(el, 'htagSugg')) || null) : null;
    const was = wasChip || wasSugg;
    const wasFocus = !!(was && document.activeElement === was);
    const none = kids.find((x) => x.matches('.muted.small:not(.tag-wait)') && x.textContent === 'No tags yet');
    chip.onclick = () => setView('tag', clean || label);
    if (wasChip) {
      wasChip.replaceWith(chip);
    } else {
      if (wasSugg) { wasSugg.setAttribute('data-tag-suppressed', '1'); wasSugg.hidden = true; }
      const last = $$(':scope > [data-htag-chip], :scope > [data-htag-adding], :scope > .tag-wait', gr).pop();
      if (last) last.after(chip);
      else {
        const before = $(':scope > .ptag-sugg, :scope > [data-htag-more], :scope > [data-htag-plus], :scope > input[data-htag-add], :scope > .muted.small', gr);
        if (before) before.before(chip); else gr.append(chip);
      }
    }
    if (none) none.hidden = true;
    if (wasFocus) chip.focus({ preventScroll: true });
    foldHeroTags(box);
    return () => {
      const hadChip = document.activeElement === chip;
      if (wasChip) { if (chip.isConnected) chip.replaceWith(wasChip); if (hadChip) wasChip.focus({ preventScroll: true }); }
      else { if (chip.isConnected) chip.remove(); if (wasSugg) { wasSugg.removeAttribute('data-tag-suppressed'); wasSugg.hidden = false; if (hadChip) wasSugg.focus({ preventScroll: true }); } }
      if (none && none.isConnected) none.hidden = false;
      if (box.isConnected) foldHeroTags(box);
    };
  };
  // Suggestions while adding: the labels on this page, then your own from everywhere (read once)
  const tagLabels = { mine: null };
  // Half-typed tags, per page and group: they outlive the page being drawn again (a tag added in the other group,
  // Pubky's answer). One being sent is kept apart until it lands, so it is never offered twice
  const heroDrafts = new Map(); const heroDraftFocus = new Set(); const heroSuggFocus = new Map(); const heroSending = new Set(); const heroTagJobs = new Map(); let heroNow = null;
  const clearHeroTagFocus = () => { heroDraftFocus.clear(); heroSuggFocus.clear(); };
  const hasHeroJob = (dk) => { for (const j of heroTagJobs.values()) if (j.dk === dk) return true; return false; };
  // A tags Try again whose page read is still on its way, per page (both groups: one read): { gen, p }
  const heroRetrying = new Map();
  // An in-flight hero song Match ("Which song is this?"), per page: { gen, p }
  const heroMatching = new Map();
  // Pubky's last tags answers for the item page on screen, per group: the page drawn again (a rating
  // saved, a bookmark) shows them while it asks again, so the stars under them don't jump for a round
  // trip. A tag edit forgets them (an earlier answer would show a removed tag again).
  // (a new map: an answer still on its way from before the edit lands in the old one). Quick redraws
  // each ask; each kept answer has its ask's number, and one that lands is kept only when it is newer
  // than the one kept (an older answer landing late doesn't stand in on the next redraw, a newer one
  // landing before the newest ask's does). A failed ask (network, 5xx) changes nothing kept.
  let heroPub = { page: null, by: new Map() };
  let heroPubAsk = 0;
  function forgetHeroPub() { heroPub.by = new Map(); }
  // (the page itself couldn't be read: its Try again; or it is gone: Back)
  const heroFallbackFocus = () => firstShown('[data-failed] [data-retry]', main) || firstShown('[data-back]', main);
  // Tracks keyboard focus on an in-flight hero tag action (add/remove/move) so a redraw returns
  // focus unless the user acted elsewhere or left the page meanwhile.
  const trackHeroFocus = (el, page) => {
    const had = document.activeElement === el; const gen = navGen; const sig = navCtl.signal;
    let acted = false; const mine = (e) => { if (!e.repeat) acted = true; }; // (a key still held is not a new press)
    if (had) for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, mine, { capture: true, passive: true, signal: sig });
    const clear = () => { for (const ev of ['pointerdown', 'keydown']) document.removeEventListener(ev, mine, { capture: true }); };
    const active = () => had && !acted && gen === navGen;
    const done = (pick) => {
      clear();
      if (!active() || !lostFocus() || !heroNow || heroNow.page !== page) return;
      // (the page itself failed to read this time: its own Try again, or Back when 404 gone)
      const nb = $('#htags'); const to = nb ? pick && pick(nb) : heroFallbackFocus();
      if (to) to.focus({ preventScroll: true });
    };
    return { gen, active, clear, done };
  };
  // (the newest draw, looked at again every 100 ms: one that started later and is done first ends
  // the wait, while the older one's read is still on its way; another page opened ends it too)
  const latestDraw = (gen) => new Promise((res) => {
    const seen = new Set(); const over = new Set(); let t = 0;
    const look = () => {
      clearTimeout(t); const d = lastDrawing;
      if (gen !== navGen || !d || over.has(d)) { res(); return; }
      if (!seen.has(d)) { seen.add(d); d.done.then(() => { over.add(d); look(); }); }
      t = setTimeout(look, 100);
    };
    look();
  });
  const openHeroAdd = async (box, ht, b, focus = true, suggFocus = null) => {
    const g = ht.groups.find((x) => x.scope === b.dataset.htagPlus); if (!g) return;
    b.hidden = true;
    b.insertAdjacentHTML('afterend', `<input class="taginput" data-htag-add="${g.scope}" list="htagsugg-${g.scope}" maxlength="20" autocomplete="off" enterkeyhint="done" placeholder="Add a tag…" aria-label="Add a tag ${esc(lower1(g.name))}"><span class="muted small tag-hint">${hasSeenTagNotice() ? 'Public on your homeserver' : 'Tags are public on Pubky'}</span><div class="htag-sugg" data-htag-sugg="${g.scope}"></div>`);
    const inp = b.nextElementSibling; const hint = inp.nextElementSibling; const suggEl = hint.nextElementSibling;
    const dk = `${ht.page}|${g.scope}`;
    let pickingSugg = false;
    const onSuggDown = (e) => { pickingSugg = !!(e.target && e.target.closest('[data-tsugg]')); };
    suggEl.onpointerdown = onSuggDown;
    suggEl.onmousedown = onSuggDown;
    suggEl.onpointercancel = () => { pickingSugg = false; };
    const close = () => { pickingSugg = false; heroDrafts.delete(dk); heroDraftFocus.delete(dk); inp.remove(); hint.remove(); suggEl.remove(); b.hidden = false; };
    if (focus) inp.focus();
    inp.oninput = () => { if (inp.value.trim()) heroDrafts.set(dk, inp.value); else heroDrafts.delete(dk); };
    const submitLabel = (raw, fromSugg = false, from = null, ev = null) => {
      pickingSugg = false;
      const label = cleanTag(raw); if (!label) { toast('Enter a tag', 'error'); return; }
      const jobKey = `${dk}|${label}`;
      const cur = heroTagJobs.get(jobKey);
      if (cur && cur.p) {
        if (!fromSugg) toast(`#${label} is being saved`);
        return cur.p;
      }
      const at = document.activeElement;
      const tr = trackHeroFocus(from && suggEl.contains(from) ? from : (suggEl.contains(at) ? at : inp), ht.page);
      if (!fromSugg) { inp.readOnly = true; inp.setAttribute('aria-busy', 'true'); inp.classList.add('is-busy'); if (inp.value.trim()) heroDrafts.set(dk, label); heroSending.add(jobKey); }
      const sel = (root) => tagSuggsOf(root, label);
      const tok = {};
      const out = trackBusyJob(heroTagJobs, jobKey, sel, ev, async () => {
        let takeOut = () => {};
        try {
          const saved = api('PUT', '/tags', { ...g.ref, label }); takeOut = showHeroAdd(box, ht, g, label);
          await saved;
          markTagNoticeSeen(); invalidateTagCaches(); forgetHeroPub();
          if (!fromSugg) { heroSending.delete(jobKey); heroDraftFocus.delete(dk); }
          if (cleanTag(heroDrafts.get(dk)) === label) heroDrafts.delete(dk);
          toast(`Tagged #${label}`);
          render().then(() => heldDrawn(ht), () => heldDrawn(ht));
          await latestDraw(tr.gen);
          tr.done((nb) => heroAddFocus(nb, g.scope));
        } catch (er) {
          const curJob = heroTagJobs.get(jobKey);
          if (curJob && curJob.tok === tok) heroTagJobs.delete(jobKey);
          if (!fromSugg) heroSending.delete(jobKey);
          takeOut(); toast(er.message, 'error');
          if (suggEl.isConnected) {
            if (!fromSugg) { inp.readOnly = false; inp.removeAttribute('aria-busy'); inp.classList.remove('is-busy'); }
            if (!fromSugg && tr.active() && lostFocus()) inp.focus({ preventScroll: true });
            tr.clear();
            if (ht.later && !hasHeroJob(dk)) { ht.later = false; drawHeroTags(ht); }
            else if (!inp.value.trim() && !inp.readOnly && !hasHeroJob(dk) && document.activeElement !== inp && !suggEl.contains(document.activeElement)) close();
          } else {
            // The page was drawn again meanwhile (the other group's tag landed): what was typed comes back there
            // (a redraw this page held won't come now)
            if (tr.active() && lostFocus()) {
              if (!fromSugg || !heroDrafts.has(dk)) heroDraftFocus.add(dk);
              else heroSuggFocus.set(dk, label);
            }
            tr.clear();
            if (heroNow && heroNow.page === ht.page) drawHeroTags(heroNow);
            if (!$('#htags')) { heroDraftFocus.delete(dk); heroSuggFocus.delete(dk); }
            heldDrawn(ht);
          }
        }
      }, { dk, label, tok });
      reapplyBusyJobs(suggEl, heroTagJobs, (j) => j.dk === dk);
      return out;
    };
    inp.onkeydown = async (e) => {
      if (escKey(e)) { e.preventDefault(); e.stopPropagation(); close(); b.focus(); return; }
      if (e.key !== 'Enter' || e.repeat || e.isComposing || e.keyCode === 229 || inp.readOnly) return; // (held down or saving, it would send a refused tag again and again)
      await submitLabel(inp.value.trim());
    };
    inp.onblur = () => setTimeout(() => { if (inp.isConnected && !inp.value.trim() && !inp.readOnly && !hasHeroJob(dk) && !pickingSugg && document.activeElement !== inp && !suggEl.contains(document.activeElement)) close(); pickingSugg = false; }, 220);
    suggEl.onkeydown = (e) => { if (!escKey(e)) return; e.preventDefault(); e.stopPropagation(); close(); b.focus(); };
    suggEl.addEventListener('focusout', inp.onblur);
    const own = () => ownNow(g).filter((t) => !tagAdding(t)).map((t) => t.label); // (one being saved: its suggestion waits with it)
    const here = ht.groups.flatMap((x) => [...(x.pub.tags || []).map(([l]) => l), ...ownNow(x).map((t) => t.label)]);
    const fill = () => { const dl = $(`#htagsugg-${g.scope}`, box); if (dl) dl.innerHTML = tagDatalistHtml(here, own()); };
    fill();
    if (!tagLabels.mine) { try { tagLabels.mine = [...new Set(((await api('GET', '/tags')).tags || []).map((t) => t.label))]; if (suggEl.isConnected) fill(); } catch { /* this page's labels will do */ } }
    if (suggEl.isConnected && canTag()) {
      let acted = false;
      const mark = (e) => { if (!e.repeat) acted = true; };
      if (suggFocus !== null) {
        suggEl.dataset.pendingSugg = suggFocus;
        for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, mark, { capture: true, passive: true, signal: navCtl.signal });
      }
      const sug = await api('GET', `/tags/suggestions?${qsOf(g.ref)}`).catch(() => null);
      if (suggFocus !== null) for (const ev of ['pointerdown', 'keydown']) document.removeEventListener(ev, mark, { capture: true });
      delete suggEl.dataset.pendingSugg;
      if (suggEl.isConnected) {
        let focused = false;
        if (sug) {
          suggEl.innerHTML = tagSuggestionsHtml(newTagsOnly(sug, own()));
          bindTagSuggestions(suggEl, (lbl, btn, ev) => submitLabel(lbl, true, btn, ev));
          reapplyBusyJobs(suggEl, heroTagJobs, (j) => j.dk === dk);
          if (suggFocus !== null && !acted && lostFocus()) {
            const sf = (suggFocus && tagSuggsOf(suggEl, suggFocus)[0]) || $('[data-tsugg]', suggEl);
            if (sf) { sf.focus({ preventScroll: true }); focused = true; }
          }
        }
        if (suggFocus !== null && !focused && !acted && lostFocus()) {
          if (inp.value.trim()) inp.focus({ preventScroll: true });
          else { close(); b.focus({ preventScroll: true }); }
        }
      }
    }
  };
  // (after a tag was added, or the song matched: the group's +, else its open box, its Try again, or what it shows)
  const heroAddFocus = (nb, scope) => [`[data-htag-plus="${scope}"]`, `input[data-htag-add="${scope}"]`, `[data-htag-retry="${scope}"]`, `[data-htag-pubretry="${scope}"]`, `[data-htag-more="${scope}"]`, `.tgroup[data-tag-scope="${scope}"] button`].map((s) => firstShown(s, nb)).find(Boolean) || null;
  // Where the focus goes in a group of tags drawn again: its Try again, its +, else (a tag being typed hides
  // the +) the box it is typed in or the group's first tag; for Pubky's part (`pub`) its own Try again
  // first, and a tag before the box
  const heroTagFallback = (box, scope, pub = false) => {
    const first = (l) => l.map((s) => firstShown(s, box)).find(Boolean) || null;
    const retry = [`[data-htag-retry="${scope}"]`, `[data-htag-pubretry="${scope}"]`]; const rest = [`input[data-htag-add="${scope}"]`, `.tgroup [data-htag-chip]`, `.tgroup [data-htag-adding]`, `.tgroup .ptag[data-htag-sugg]`];
    return first([...(pub ? retry.reverse() : retry), `[data-htag-plus="${scope}"]`, '[data-htag-plus]', ...(pub ? rest.reverse() : rest)]);
  };
  const openHeroTagSheet = (ht, focusLabel = null, returnFocus = null) => {
    const gen = navGen; const pageKey = ht.page;
    return openTagSheet({
      title: ht.title || state.itemTitle || '',
      kind: ht.kind,
      linkName: ht.linkName,
      groups: ht.groups,
      suggested: ht.suggested,
      canEdit: ht.canEdit,
      focusLabel,
      returnFocus,
      isLive: () => gen === navGen && !!heroNow && heroNow.page === pageKey,
      fallbackFocus: (unLbl = null) => {
        const nb = $('#htags'); if (!nb) return heroFallbackFocus();
        const key = focusLabel || unLbl;
        return (key && firstShown(`[data-htag-chip="${CSS.escape(key)}"], [data-htag-adding="${CSS.escape(key)}"], .ptag[data-htag-sugg="${CSS.escape(key)}"]`, nb))
          || firstShown('[data-htag-more], [data-htag-plus], .tgroup [data-htag-chip], .tgroup [data-htag-adding]', nb)
          || heroFallbackFocus();
      },
      onMutate: async () => {
        if (gen !== navGen || !heroNow || heroNow.page !== pageKey) return;
        await render().catch(() => {});
        await latestDraw(gen);
        if (gen === navGen && heroNow && heroNow.page === pageKey) {
          await Promise.all(heroNow.groups.map((g) => g.pubAsking).filter(Boolean)).catch(() => {});
        }
      },
    });
  };
  const bindHeroTags = (box, ht) => {
    const del = (ref, label) => api('DELETE', `/tags?${qsOf({ ...ref, label })}`);
    const toggleHeroChip = async (label, isSugg, b, ev) => {
      if (!ht.canEdit) { setView('tag', label); return; }
      const { songGroup, linkGroup, items } = mergeHeroTags(ht);
      const primary = heroPrimaryGroup(ht);
      const entry = items.find((x) => x.label === label || cleanTag(x.label) === cleanTag(label));
      const writeGroup = isSugg || !(entry && entry.own)
        ? (primary && !primary.unread && primary.own ? primary : null)
        : (entry.ownSong ? songGroup : linkGroup);
      if (!writeGroup || !writeGroup.ref || writeGroup.unread || !writeGroup.own) {
        toast('Your tags didn’t load yet — tap Try again', 'error');
        const rt = firstShown('[data-htag-retry]', $('#htags'));
        if (rt) rt.focus({ preventScroll: true });
        return;
      }
      const adding = isSugg || !(entry && entry.own);
      const clean = cleanTag(label);
      const ownObj = entry && (entry.ownSong || entry.ownLink);
      const exactLabel = adding ? clean : (ownObj ? ownObj.label : (entry ? entry.label : label));
      const jobKey = `${ht.page}|toggle|${clean || exactLabel}`;
      const cur = heroTagJobs.get(jobKey);
      if (cur && cur.p) return cur.p;
      const tr = trackHeroFocus(b, ht.page);
      const chipBox = $('#htags');
      const chipIdx = chipBox ? Math.max(0, $$('[data-htag-chip]', chipBox).indexOf(b)) : 0;
      const sel = (root) => [
        ...$$('[data-htag-chip]', root).filter((el) => el.dataset.htagChip === exactLabel || cleanTag(el.dataset.htagChip) === clean),
        ...$$('.ptag[data-htag-sugg]', root).filter((el) => el.dataset.htagSugg === label || cleanTag(el.dataset.htagSugg) === clean),
      ];
      return trackBusyJob(heroTagJobs, jobKey, sel, ev, async () => {
        try {
          if (adding) {
            const saved = api('PUT', '/tags', { ...writeGroup.ref, label: exactLabel });
            const takeOut = showHeroAdd(box, ht, writeGroup, exactLabel);
            try { await saved; } catch (err) { takeOut(); throw err; }
            markTagNoticeSeen();
          } else {
            await del(writeGroup.ref, exactLabel);
          }
          invalidateTagCaches(); forgetHeroPub();
          if (Array.isArray(writeGroup.own)) {
            if (adding && !writeGroup.own.some((t) => cleanTag(t.label) === clean)) writeGroup.own.push({ label: exactLabel, synced: true });
            if (!adding) writeGroup.own = writeGroup.own.filter((t) => t.label !== exactLabel && cleanTag(t.label) !== clean);
          }
          if (writeGroup.pub && Array.isArray(writeGroup.pub.tags)) {
            const idx = writeGroup.pub.tags.findIndex(([l]) => l === exactLabel || cleanTag(l) === clean);
            if (adding) {
              if (idx >= 0) writeGroup.pub.tags[idx][1] += 1;
              else writeGroup.pub.tags.push([exactLabel, 1]);
            } else if (idx >= 0) {
              writeGroup.pub.tags[idx][1] = Math.max(0, writeGroup.pub.tags[idx][1] - 1);
              if (writeGroup.pub.tags[idx][1] === 0) writeGroup.pub.tags.splice(idx, 1);
            }
          }
          drawHeroTags(ht);
          const msg = adding
            ? `Tagged #${exactLabel}`
            : (writeGroup.scope === 'link' ? `Removed #${exactLabel} from ${ht.linkName} link` : `Removed #${exactLabel}`);
          const pageKey = ht.page;
          const undoGen = navGen;
          toast(msg, '', {
            label: 'Undo',
            run: async (had) => {
              if (adding) await del(writeGroup.ref, exactLabel);
              else await api('PUT', '/tags', { ...writeGroup.ref, label: exactLabel });
              invalidateTagCaches(); forgetHeroPub();
              if (undoGen !== navGen) return;
              await render().catch(() => {});
              await latestDraw(undoGen);
              if (undoGen === navGen && heroNow && heroNow.page === pageKey) {
                await Promise.all(heroNow.groups.map((g) => g.pubAsking).filter(Boolean)).catch(() => {});
              }
              if (had && undoGen === navGen && lostFocus() && !document.querySelector('dialog[open]') && heroNow && heroNow.page === pageKey) {
                const nb = $('#htags');
                if (nb) {
                  const to = firstShown(`[data-htag-chip="${CSS.escape(exactLabel)}"]`, nb)
                    || $$('.ptag[data-htag-sugg]', nb).find((el) => shown(el) && cleanTag(el.dataset.htagSugg) === clean)
                    || heroAddFocus(nb, writeGroup.scope);
                  if (to) to.focus({ preventScroll: true });
                }
              }
            },
          });
          render().catch(() => {});
          await latestDraw(tr.gen);
          tr.done((nb) => {
            const rest = $$('[data-htag-chip]', nb);
            return firstShown(`[data-htag-chip="${CSS.escape(exactLabel)}"]`, nb)
              || (rest.length ? rest[Math.min(chipIdx, rest.length - 1)] : null)
              || heroAddFocus(nb, writeGroup.scope);
          });
        } catch (er) {
          if (!b.isConnected && heroNow && heroNow.page === ht.page) {
            const stay = tr.active() && !document.querySelector('dialog[open]') && (lostFocus() || $('#htags')?.contains(document.activeElement));
            tr.clear();
            drawHeroTags(heroNow);
            if (stay) {
              const nb = $('#htags');
              const to = (nb && (sel(nb).find(shown) || heroAddFocus(nb, writeGroup.scope))) || heroFallbackFocus();
              if (to && (lostFocus() || nb?.contains(document.activeElement))) to.focus({ preventScroll: true });
            }
          } else {
            tr.clear();
            if (b.isConnected && tr.active() && (lostFocus() || $('#htags')?.contains(document.activeElement))) b.focus({ preventScroll: true });
          }
          toast(er.message, 'error');
        }
      }, { dk: `${ht.page}|${writeGroup.scope}`, label: exactLabel });
    };
    const noRepeat = (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault(); };
    $$('[data-htag-adding]', box).forEach((b) => { b.onkeydown = noRepeat; b.onclick = () => setView('tag', b.dataset.htagAdding); });
    $$('[data-htag-chip]', box).forEach((b) => { b.onkeydown = noRepeat; b.onclick = (e) => toggleHeroChip(b.dataset.htagChip, false, b, e); });
    $$('.ptag[data-htag-sugg]', box).forEach((b) => { b.onkeydown = noRepeat; b.onclick = (e) => toggleHeroChip(b.dataset.htagSugg, true, b, e); });
    $$('[data-htag-more]', box).forEach((b) => { b.onkeydown = noRepeat; b.onclick = () => openHeroTagSheet(ht, null, b); });
    bindTagLongPress($('.tgroup', box) || box, (lbl, anchor) => openHeroTagSheet(ht, lbl, anchor));
    $$('[data-htag-plus]', box).forEach((b) => { b.onkeydown = noRepeat; b.onclick = () => { openHeroAdd(box, ht, b); }; });
    $$('[data-htag-retry]', box).forEach((b) => {
      const scope = b.dataset.htagRetry; const page = ht.page; const rk = page;
      const waiting = () => { const fl = heroRetrying.get(rk); return fl && fl.gen === navGen ? fl : null; };
      const was = waiting(); if (was) busy(b, () => was.p);
      b.onkeydown = noRepeat;
      b.onclick = () => {
        const fl = waiting(); if (fl) return fl.p;
        const had = document.activeElement === b; const gen = navGen; const sig = navCtl.signal;
        let acted = false; const mine = (e) => { if (!e.repeat) acted = true; };
        for (const e of ['pointerdown', 'keydown']) document.addEventListener(e, mine, { capture: true, passive: true, signal: sig });
        const mark = { gen };
        const place = () => {
          for (const e of ['pointerdown', 'keydown']) document.removeEventListener(e, mine, { capture: true });
          if (heroRetrying.get(rk) === mark) heroRetrying.delete(rk);
          if (gen !== navGen || !had || acted || !lostFocus() || !heroNow || heroNow.page !== page) return;
          const nb = $('#htags'); const to = nb ? heroTagFallback(nb, scope) : heroFallbackFocus();
          if (to) to.focus({ preventScroll: true });
        };
        render();
        mark.p = latestDraw(gen).then(place, place);
        heroRetrying.set(rk, mark);
        $$('[data-htag-retry], [data-htag-pubretry]', box).forEach((x) => { if (x !== b) busy(x, () => mark.p); });
        return mark.p;
      };
    });
    $$('[data-htag-pubretry]', box).forEach((b) => {
      const pageRead = () => { const fl = heroRetrying.get(ht.page); return fl && fl.gen === navGen ? fl.p : null; };
      const tg = ht.groups.find((x) => x.scope === b.dataset.htagPubretry);
      const on = (tg && tg.pubAsking) || ht.groups.find((g) => !g.pub.unknown && g.pub.state === 'error' && g.pubAsking)?.pubAsking || pageRead();
      if (on) busy(b, () => on);
      b.onkeydown = noRepeat;
      b.onclick = () => {
        const pr = pageRead(); if (pr) return pr;
        const ask = ht.groups.filter((g) => !g.pub.unknown && (g.pub.state === 'error' || g.scope === b.dataset.htagPubretry));
        return ht.askPub && ask.length ? Promise.all(ask.map((g) => g.pubAsking || ht.askPub(g))) : undefined;
      };
    });
    const m = $('[data-htag-match]', box); if (m) bindHeroMatch(m, ht);
    reapplyBusyJobs(box, heroTagJobs, (j) => j.dk && j.dk.startsWith(`${ht.page}|`));
  };
  // Match on a song's page asks "Which song is this?" here, as the song's row does; the page drawn again
  // meanwhile (or left and opened again while the ask is still out) shows the same wait. Then the focus
  // goes to the song's tags; stopped, back to Match
  const sameItemPage = (pageKey) => () => state.view === 'item' && !!state.viewArg && `${state.viewArg.kind}:${state.viewArg.id}` === pageKey;
  const runMatchTrack = (tid, fallback, pageKey, onDone, opts = {}) => {
    const existing = pageKey ? heroMatching.get(pageKey) : null;
    if (existing) return opts.saveOnly ? existing.save : existing.p;
    const gen = navGen;
    const still = pageKey ? sameItemPage(pageKey) : (() => navGen === gen);
    const slot = takeWhichSlot(tid, songTitle(fallback), still);
    if (!slot) return Promise.resolve(onDone ? onDone(null, gen) : null).then(() => null);
    const mark = { gen };
    mark.save = (async () => {
      let done = null;
      try {
        const tr = trackRead(tid) || await inAMinute('The node', 'GET', `/library/tracks/${encodeURIComponent(tid)}`, slot.ac.signal).catch(() => fallback);
        if (!slot.ac.signal.aborted && still()) done = await whichSong(tr, still, slot);
        if (done) toast(`Identified: ${songTitle(done)}`);
      } finally {
        if (pageKey && heroMatching.get(pageKey) === mark) heroMatching.delete(pageKey);
        if (whichActive === slot) whichActive = null;
      }
      return done;
    })();
    mark.p = mark.save.then(async (done) => {
      if (onDone) await onDone(done, gen);
      return done;
    });
    mark.p.catch(() => {}); // (whoever waits for it, or for `save`, still gets the error)
    if (pageKey) heroMatching.set(pageKey, mark);
    return opts.saveOnly ? mark.save : mark.p;
  };
  const identifySongTrack = (tid, song) => {
    const fallback = { id: tid, title: song.title, artists: song.artist ? [{ name: song.artist }] : [], duration_ms: song.duration_ms || 0 };
    const onSongPage = state.view === 'item' && state.viewArg && state.viewArg.kind === 'song' && state.viewArg.id === `lib-${tid}`;
    const pageKey = onSongPage ? `song:lib-${tid}` : null;
    // (not waited for: the ⋯ it came from is done once the match is saved, see keepMenuRowFocus)
    return runMatchTrack(tid, fallback, pageKey, (done, gen) => {
      if (!done) return;
      if (pageKey ? sameItemPage(pageKey)() : gen === navGen) render().catch(() => {});
    }, { saveOnly: true });
  };
  const focusHeroMatchDone = () => {
    const nb = $('#htags'); const m = firstShown('[data-htag-match]', main);
    const to = (!m && nb && heroAddFocus(nb, 'song')) || m || firstShown('#iplay', main) || heroFallbackFocus();
    if (to) to.focus({ preventScroll: true });
  };
  const bindHeroMatch = (b, ht) => {
    const waiting = () => { const m = heroMatching.get(ht.page); return m ? m.p : null; };
    const on = waiting(); if (on) busy(b, () => on);
    b.onclick = () => {
      if (ht.match.trackId == null) return setView('identify', { tracks: ht.match.tracks });
      const now = waiting();
      const had = document.activeElement === b; const act = watchAct(had, 'dialog, [data-htag-match]');
      const same = sameItemPage(ht.page);
      if (now) {
        const curGen = navGen;
        return now.finally(async () => {
          try { if (curGen === navGen && same()) await latestDraw(curGen); } finally { act.stop(); }
          if (had && !act.acted() && curGen === navGen && lostFocus()) focusHeroMatchDone();
        });
      }
      return runMatchTrack(ht.match.trackId, ht.match.track, ht.page, async (done, gen) => {
        try {
          if (gen !== navGen) {
            // (left and opened again meanwhile: that page may have been read before the match)
            if (done && same()) {
              const curGen = navGen;
              await latestDraw(curGen);
              if (curGen === navGen && same()) {
                const hadMatch = keyedLast && !!document.activeElement && document.activeElement.matches('[data-htag-match]');
                const reAct = watchAct(hadMatch, 'dialog, [data-htag-match]');
                render().catch(() => {}); await latestDraw(curGen); reAct.stop();
                if (hadMatch && !reAct.acted() && curGen === navGen && lostFocus()) focusHeroMatchDone();
              }
            }
            return;
          }
          if (done) { render().catch(() => {}); await latestDraw(gen); }
        } finally { act.stop(); }
        if (had && !act.acted() && gen === navGen && lostFocus()) focusHeroMatchDone();
      });
    };
  };
  // The faces come with the people's names and pictures once their profiles are read
  const fillHeroFaces = async (box, ht) => {
    const ids = ht.groups.flatMap((g) => Object.values(g.pub.faces || {}).flat());
    if (!ids.length || ids.every((x) => profileCache.has(x))) return;
    const cards = await loadProfiles(ids);
    if (!box.isConnected || box.dataset.for !== ht.key) return;
    const got = new Map(cards.map((c) => [c.id, c]));
    const pick = (id) => got.get(id) || cardOf(id);
    $$('[data-htag-faces]', box).forEach((b) => { const g = ht.groups.find((x) => x.scope === b.dataset.htagFaces); const fids = facesOf(g.pub, b.dataset.label); b.innerHTML = tagFaces(fids.map(pick), new Map(g.pub.tags || []).get(b.dataset.label) || fids.length); });
  };
  let heroTagsRo = null;
  // A redraw held while a typed tag is sent (ht.held): it settles once the tags are drawn again (the
  // send failed: this page; it landed: the page drawn again) or the page is gone, so a Pubky Try again
  // whose answer was held spins until that answer is on screen
  const heldDrawn = (ht) => { const done = ht.release; ht.held = ht.release = null; if (done) done(); };
  const drawHeroTags = (ht) => {
    const box = $('#htags'); if (!box || box.dataset.for !== ht.key) { heldDrawn(ht); return; }
    // Half-typed tags stay when the public tags come in meanwhile (each group's own); while one is being sent, the
    // redraw waits for its answer
    heroNow = ht;
    const typing = $$('input[data-htag-add]', box);
    if (typing.some((t) => t.readOnly || hasHeroJob(`${ht.page}|${t.dataset.htagAdd}`))) { ht.later = true; return ht.held || (ht.held = new Promise((res) => { ht.release = res; })); }
    const ae = document.activeElement;
    const open = new Map(typing.map((t) => {
      const sc = t.dataset.htagAdd;
      const sg = $(`[data-htag-sugg="${sc}"]`, box);
      const inSugg = ae && sg && sg.contains(ae);
      const pendSugg = sg && sg.dataset.pendingSugg != null ? sg.dataset.pendingSugg : null;
      return [sc, { value: t.value, sel: [t.selectionStart, t.selectionEnd, t.selectionDirection || 'none'], focus: ae === t, suggFocus: ae === t ? null : (inSugg ? (ae.dataset?.tsugg || '') : pendSugg) }];
    }));
    // A group's + or Try again with the focus keeps it across the redraw (Pubky's answer coming in);
    // a Try again gone meanwhile (your tags read, Pubky's answer in) hands it to the group's +, or, with
    // no + (a listener), to its first tag
    // (a listener's group given the focus with nothing in it to press, below, keeps it too)
    const fb = document.activeElement;
    const fbScope = box.contains(fb) && fb.matches('[data-htag-plus], [data-htag-retry], [data-htag-pubretry], [data-htag-chip], [data-htag-adding], .ptag[data-htag-sugg], [data-htag-more], .tgroup[data-navfocus]') ? (fb.closest('.tgroup')?.dataset.tagScope || fb.dataset.tagScope) : null;
    const fbPub = !!fbScope && fb.matches('[data-htag-pubretry], [data-htag-chip], [data-htag-adding], .ptag[data-htag-sugg], [data-htag-more], .tgroup[data-navfocus]');
    const fbChipIdx = fb && fb.matches('[data-htag-chip], [data-htag-adding]') ? Math.max(0, $$('[data-htag-chip], [data-htag-adding]', box).indexOf(fb)) : -1;
    const fbSel = fbScope && fb.matches('[data-htag-chip], [data-htag-adding], .ptag[data-htag-sugg], [data-htag-more]') ? (
      fb.dataset.htagChip || fb.dataset.htagAdding ? ['chip', 'adding'].map((x) => `.tgroup [data-htag-${x}="${CSS.escape(fb.dataset.htagChip || fb.dataset.htagAdding)}"]`).join(', ')
      : fb.dataset.htagSugg ? `.tgroup .ptag[data-htag-sugg="${CSS.escape(fb.dataset.htagSugg)}"]`
      : `[data-htag-more="${fb.dataset.htagMore}"]`
    ) : null;
    // What was typed on this page before it was drawn again, except one being sent
    let plusWant = null; // (a suggestion refused after a redraw: no box to open again, the + gets the focus)
    ht.groups.forEach((g) => {
      const dk = `${ht.page}|${g.scope}`;
      const wantFocus = heroDraftFocus.has(dk); heroDraftFocus.delete(dk);
      const wantSugg = heroSuggFocus.get(dk) ?? null; heroSuggFocus.delete(dk);
      if (wantFocus && !open.has(g.scope) && !heroDrafts.has(dk)) plusWant = g.scope;
      const cur = open.get(g.scope);
      if (cur && cur.suggFocus === null && !cur.focus && wantSugg !== null && lostFocus()) cur.suggFocus = wantSugg;
      if (!cur && heroDrafts.has(dk) && !heroSending.has(`${dk}|${cleanTag(heroDrafts.get(dk))}`)) open.set(g.scope, { value: heroDrafts.get(dk), focus: !wantSugg && wantFocus && lostFocus(), suggFocus: wantSugg && lostFocus() ? wantSugg : null });
    });
    // An empty input nobody is in isn't kept (it would never close)
    const drafts = [...open].filter(([, d]) => d.value.trim() || d.focus || d.suggFocus !== null).map(([scope, d]) => ({ scope, ...d }));
    // Not matched yet: one small row under Play and the others (owner, 2026-11-08: the full-width
    // button above Play was "placed weirdly and very large"); other notes stay with the tags
    const slot = $('#hmatch');
    const matchRow = ht.note && ht.match && slot;
    const existingSet = new Set(ht.groups.flatMap((g) => [...(g.pub.tags || []).map(([l]) => cleanTag(l)), ...ownNow(g).map((t) => cleanTag(t.label))]).filter(Boolean));
    const seenExtra = new Set(existingSet);
    const extraList = [];
    for (const t of (ht.suggested || [])) {
      const k = t && t.label ? cleanTag(t.label) : '';
      if (k && !seenExtra.has(k)) { seenExtra.add(k); extraList.push(t); }
    }
    const extraItems = extraList.map((t) => tagChip(t.label, { suggested: true, ariaLabel: tagCountAria(t.label, { suggested: true }), attrs: `data-htag-sugg="${esc(t.label)}"` })).join('');
    const groupsHtml = ht.groups.length
      ? heroTagFlow(ht, extraItems)
      : extraItems
        ? `<div class="tgroup" data-tag-scope="song" role="group" aria-label="Tags">${extraItems}${ht.open.has('song') ? '' : '<button type="button" class="ptag ptag-more" data-htag-more="song" hidden></button>'}</div>`
        : '';
    box.innerHTML = `${groupsHtml}${ht.note && !matchRow ? `<p class="hnote small"><span class="muted">${esc(ht.note)}</span>${ht.match ? ` <button class="btn sm" data-htag-match>${esc(ht.match.label)}</button>` : ''}</p>` : ''}${ht.groups.map((g) => `<datalist id="htagsugg-${g.scope}"></datalist>`).join('')}`;
    box.hidden = !box.textContent.trim() && !ht.groups.length && !extraItems;
    if (slot) {
      slot.innerHTML = matchRow ? `<p class="hmatch small"><span class="muted" title="${esc(ht.note)}">Not matched to MusicBrainz</span><span class="muted" aria-hidden="true">·</span><button class="lnk hmatch-btn" data-htag-match aria-label="${esc(ht.match.label)}" title="${esc(ht.note)}">Match</button></p>` : '';
      const mb = $('[data-htag-match]', slot); if (mb) bindHeroMatch(mb, ht);
    }
    bindHeroTags(box, ht);
    drafts.forEach((d) => { const b = $(`[data-htag-plus="${d.scope}"]`, box); if (b) { openHeroAdd(box, ht, b, d.focus, d.suggFocus); const inp = $(`input[data-htag-add="${d.scope}"]`, box); if (inp) { inp.value = d.value; if (d.sel && d.focus) try { inp.setSelectionRange(d.sel[0], d.sel[1], d.sel[2]); } catch { /* non-selectable */ } } } });
    foldHeroTags(box);
    if (plusWant && lostFocus()) { const p = firstShown(`[data-htag-plus="${plusWant}"]`, box); if (p) p.focus({ preventScroll: true }); }
    if (fbScope && lostFocus()) {
      const want = fbSel && box.querySelector(fbSel);
      const nextChips = fbChipIdx >= 0 ? $$('[data-htag-chip], [data-htag-adding]', box).filter(shown) : [];
      const nextChip = nextChips.length ? nextChips[Math.min(fbChipIdx, nextChips.length - 1)] : null;
      const more = fbSel && box.querySelector(`[data-htag-more="${fbScope}"]`);
      const plus = fb.matches('[data-htag-plus]') && firstShown(`[data-htag-plus="${fbScope}"]`, box); // (the + keeps it, whatever Pubky answered)
      const to = plus || (want && shown(want) && want)
        || nextChip
        || (more && shown(more) && more)
        || heroTagFallback(box, fbScope, fbPub);
      // (nothing to press in it now, a listener's group with no tags: the group itself, no ring; else the tags)
      const gr = to || !fbPub ? null : box.querySelector(`.tgroup[data-tag-scope="${fbScope}"]`) || box;
      if (gr) { gr.setAttribute('tabindex', '-1'); gr.dataset.navfocus = ''; gr.addEventListener('blur', () => { gr.removeAttribute('tabindex'); delete gr.dataset.navfocus; }, { once: true }); }
      if (to || gr) (to || gr).focus({ preventScroll: true });
    }
    // One observer, on the current box (a redrawn page has a new one)
    if (!box.dataset.fold && window.ResizeObserver) { box.dataset.fold = '1'; if (heroTagsRo) heroTagsRo.disconnect(); let w = box.clientWidth; heroTagsRo = new ResizeObserver(() => { if (!box.isConnected) { heroTagsRo.disconnect(); return; } if (box.clientWidth !== w) { w = box.clientWidth; foldHeroTags(box); } }); heroTagsRo.observe(box); }
    fillHeroFaces(box, ht);
    heldDrawn(ht);
  };
  let heroTagsGen = 0;
  // Ratings are 1–10: five stars in halves (7 shows three and a half).
  const starsText = (v) => (v ? `${Math.floor(v / 2) || ''}${v % 2 ? '½' : ''}` : '');
  const starFill = (v, n) => (!v ? 0 : v >= 2 * n ? 2 : v === 2 * n - 1 ? 1 : 0);
  const reviewRow = (r) => { const v = r ? r.rating : null; return `<div class="reviewrow"><span class="eyebrow">My rating</span><span class="stars" id="stars" role="group" aria-label="My rating, in half stars">${[1, 2, 3, 4, 5].map((n) => `<span class="star f${starFill(v, n)}"><span class="glyph" aria-hidden="true">★</span><button class="half l" data-rate="${2 * n - 1}" aria-pressed="${v === 2 * n - 1}" aria-label="${n - 1 ? `${n - 1} and a half stars` : 'Half a star'}" title="${starsText(2 * n - 1)}"></button><button class="half r" data-rate="${2 * n}" aria-pressed="${v === 2 * n}" aria-label="${n} star${n === 1 ? '' : 's'}" title="${n}"></button></span>`).join('')}</span><span class="ratingval" id="ratingval">${v ? `${starsText(v)} of 5` : ''}</span><button class="btn sm ghost" id="notesbtn">${r && r.text ? 'Edit notes' : 'Add notes'}</button>${r && r.text ? `<div class="notes clamp" id="notes">${esc(r.text)}</div><button type="button" class="lnk small notes-more" id="notesmore" aria-controls="notes" aria-expanded="false" hidden>More</button>` : ''}<div class="notes-edit" id="notesedit" hidden><textarea class="input" id="notestext" rows="3" placeholder="Notes, kept privately on your homeserver">${esc(r ? r.text : '')}</textarea><div class="actions" style="margin-top:8px"><button class="btn primary sm" id="notessave">Save</button><button class="btn sm ghost" id="notescancel">Cancel</button></div></div></div>`; }; // lint-allow-glyph: the stars are the rating component's own styled glyphs
  // (an item's rating and notes are saved one after the other, each from what the one before came to: two
  // at once would each send the other's old value. They also go on when the page is left meanwhile)
  const reviewSaving = new Map(); // item -> { n: saves on their way, rates: of them stars, rating, text: as last saved, last, savedSeq: reviewSeq at the last save }
  let reviewSeq = 0; // monotonic sequence across GET /reviews reads and completed saves
  const nextReviewRead = () => ++reviewSeq;
  let reviewKey = null; // (the item whose stars are on the page)
  let reviewShow = () => {}; // (shows another rating on them, without a redraw)
  const notesDrafts = new Map(); // item -> { ta, was, gen, mark }: its open notes box, what it held when opened, and that opening (the same over redraws)
  let starBack = null; // { star, gen }: the star the focus comes back to with a save's redraw (it shows what is saved, not that star's value)
  const bindReviewRow = (ref, r, readSeq = 0) => {
    const stars = $('#stars'); if (!stars) return;
    const key = Object.entries(ref).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('&');
    // (drawn anew: drop only when its /reviews read began after the last save landed; an older one shows what was
    // saved, also while the next star is on its way)
    reviewKey = key; const kept = reviewSaving.get(key); const older = !!kept && readSeq < kept.savedSeq; if (kept && !kept.n && !older) reviewSaving.delete(key);
    // (no notes while a star is saved: the redraw would take them)
    const notesOff = () => { const nb = $('#notesbtn'); if (nb && reviewKey === key) nb.disabled = !!(reviewSaving.get(key) || {}).rates; };
    notesOff();
    const save = async (kind, val) => {
      const at = document.activeElement; const rate = kind === 'rate';
      const star = rate && stars.contains(at) ? at.dataset.rate : null; const had = rate ? !!star : at === $('#notessave');
      const gen = navGen; const { kind: k0, id: id0 } = state.viewArg || {}; const act = watchAct(had);
      const s = reviewSaving.get(key) || { n: 0, rates: 0, rating: r ? r.rating : null, text: (r && r.text) || '', last: Promise.resolve(), savedSeq: 0 };
      // (the star that is shown as set, and is what is saved, pressed again clears the rating)
      const next = rate && !s.rates && cur === val && s.rating === val ? null : val;
      reviewSaving.set(key, s); s.n++; if (rate) { s.rates++; notesOff(); }
      const mark = rate ? null : (notesDrafts.get(key) || {}).mark;
      const sent = s.last.then(async () => {
        const rating = rate ? next : s.rating; const text = rate ? s.text : val;
        if (rating == null && !text) await api('DELETE', '/reviews?' + new URLSearchParams(Object.entries(ref).map(([k, v]) => [k, String(v)])).toString()); else await api('PUT', '/reviews', { ...ref, rating, text });
        Object.assign(s, { rating, text, savedSeq: ++reviewSeq });
      }).finally(() => { s.n--; if (rate) s.rates--; });
      s.last = sent.catch(() => {});
      try { await sent; } catch (e) { act.stop(); notesOff(); toast(e.message, 'error'); return; }
      // (the redraw closes the box, unless it was changed since Save; a box closed and opened again meanwhile stays, with the saved note)
      const dr = !rate && notesDrafts.get(key);
      if (dr && dr.mark === mark) { if (dr.ta.value.trim() === val) { dr.was = dr.ta.value; dr.gen = -1; } else dr.was = val; }
      toast('Review saved');
      // (under a comment or a tag being typed the star shows, and the page is drawn again once that is done; the
      // press itself is over, so the same star can be pressed again)
      const showLater = () => { if (!rate || !commentWriting()) return false; if (reviewKey === key) reviewShow(s.rating); notesOff(); renderAfterTyping(); return true; };
      if (gen !== navGen) {
        // (left and opened again meanwhile: that page may have been read before this was saved. Once it is drawn, it is drawn again)
        // (also the same item under its other id, a library song's own and its match's)
        const same = () => state.view === 'item' && !!state.viewArg && ((state.viewArg.kind === k0 && state.viewArg.id === id0) || (reviewKey === key && !!$('#stars', main)));
        if (state.view === 'item' && lastDrawing && lastDrawing.on) await lastDrawing.done;
        if (same() && !showLater()) render();
        return;
      }
      if (showLater()) { act.stop(); return; }
      // (outside the queue: a redraw of a page left meanwhile never ends)
      const back = { star, gen }; starBack = back; await Promise.resolve(render()).catch(() => {}); notesOff();
      if (had && !act.acted() && gen === navGen && lostFocus()) {
        const to = $(rate ? `#stars [data-rate="${star}"]` : '#notesbtn', main) || heroFallbackFocus();
        if (to) to.focus({ preventScroll: true });
      }
      if (starBack === back) starBack = null; act.stop();
    };
    let cur = r ? r.rating : null;
    const paint = (v) => $$('.star', stars).forEach((s, i) => { s.className = `star f${starFill(v, i + 1)}`; });
    reviewShow = (v) => { if (cur === v) return; cur = v; paint(v); $$('[data-rate]', stars).forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.rate) === v))); const rv = $('#ratingval'); if (rv) rv.textContent = v ? `${starsText(v)} of 5` : ''; };
    if (older) reviewShow(kept.rating);
    stars.onkeydown = (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault(); };
    $$('[data-rate]', stars).forEach((b) => {
      b.onmouseenter = () => paint(Number(b.dataset.rate));
      b.onfocus = () => { if (!starBack || starBack.gen !== navGen || starBack.star !== b.dataset.rate) paint(Number(b.dataset.rate)); };
      // (busy until it is saved and the page drawn again with it: a quick second press on the same
      // star sends nothing, and the next one, on the new star, clears it)
      b.onclick = () => save('rate', Number(b.dataset.rate));
    });
    stars.onmouseleave = () => paint(cur);
    stars.addEventListener('focusout', () => paint(cur));
    // Saved notes show their first lines; More shows them all (measured again when the width or the
    // text size changes, as the About blurb is)
    const savedText = older ? (kept.text || '') : ((r && r.text) || '');
    const ed = $('#notesedit'); const nb = $('#notesbtn'); const nt = $('#notestext');
    let notes = $('#notes'); let more = $('#notesmore');
    if (older) {
      nb.textContent = savedText ? 'Edit notes' : 'Add notes';
      if (savedText) {
        if (!notes && ed) { ed.insertAdjacentHTML('beforebegin', '<div class="notes clamp" id="notes"></div><button type="button" class="lnk small notes-more" id="notesmore" aria-controls="notes" aria-expanded="false" hidden>More</button>'); notes = $('#notes'); more = $('#notesmore'); }
        if (notes) notes.textContent = savedText;
      } else {
        if (notes) { notes.remove(); notes = null; }
        if (more) { more.remove(); more = null; }
      }
    }
    const syncMore = () => { if (notes && more && !notes.hidden && notes.classList.contains('clamp')) more.hidden = !(notes.scrollHeight > notes.clientHeight + 2); };
    if (notes && more) {
      more.onclick = () => { const open = notes.classList.toggle('clamp') === false; more.textContent = open ? 'Less' : 'More'; more.setAttribute('aria-expanded', String(open)); };
      syncMore(); if (window.ResizeObserver) new ResizeObserver(syncMore).observe(notes);
    }
    if (ed) ed.onkeydown = (e) => { if (escKey(e)) { e.preventDefault(); e.stopPropagation(); $('#notescancel').click(); } };
    // The box stays open with what is typed in it, and the cursor's place, when the page is drawn again: after
    // a star, a tag, or an answer that was on its way when it was opened. Left and opened again: only if something was typed
    const openNotes = (was, mark) => { notesDrafts.set(key, { ta: nt, was, gen: navGen, mark }); $('#notesedit').hidden = false; nb.hidden = true; if (notes) { notes.hidden = true; more.hidden = true; } };
    const dr = notesDrafts.get(key); const typed = !!dr && dr.ta.value !== dr.was;
    if (typed) nt.value = dr.ta.value;
    else if (older) nt.value = savedText;
    if (typed || (dr && dr.gen === navGen)) { nt.setSelectionRange(dr.ta.selectionStart, dr.ta.selectionEnd); openNotes(typed ? dr.was : nt.value, dr.mark); } else notesDrafts.delete(key);
    nb.onclick = () => { openNotes(nt.value, {}); nt.focus(); };
    $('#notescancel').onclick = () => { notesDrafts.delete(key); nt.value = savedText; $('#notesedit').hidden = true; nb.hidden = false; if (notes) { notes.hidden = false; more.hidden = notes.classList.contains('clamp'); syncMore(); } const to = (!nb.disabled && nb) || $(`#stars [data-rate="${cur || 1}"]`, main) || $('[data-rate]', stars); if (to) to.focus(); };
    $('#notessave').onclick = () => save('notes', nt.value.trim());
  };
