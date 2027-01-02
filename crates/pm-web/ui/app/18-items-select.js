  // ---- one row, one tile, one menu (docs/ux/08-item-page.md) ----
  // A node link with this browser's sign-in, for the places that load it (an <img>, MediaSession
  // artwork). Never in data sent to the node: a queue item's image is kept as the page gave it.
  // A node link is a relative `/v1/` link or an absolute one on this page's own origin (the node
  // drops the sign-in from both); any other site's link is left alone. A link saved before (a
  // browser queue in localStorage) may already hold a sign-in: every `token` key, read as the
  // node reads it (decoded, any case), goes first, so there is one, joined to the link's query.
  const isTokenKey = (p) => { try { return decodeURIComponent(p.split('=')[0].replace(/\+/g, ' ')).toLowerCase() === 'token'; } catch { return false; } };
  const imgSrc = (u) => {
    if (!u) return u;
    let origin = '';
    if (!u.startsWith('/v1/')) {
      if (!/^https?:\/\//i.test(u)) return u;
      let x; try { x = new URL(u); } catch { return u; }
      if (x.origin !== location.origin || !x.pathname.startsWith('/v1/')) return u;
      origin = x.origin; u = x.pathname + x.search + x.hash;
    }
    const [head, hash = ''] = u.split('#');
    const [path, query = ''] = head.split('?');
    const keep = query.split('&').filter((p) => p && !isTokenKey(p));
    if (state.token) keep.push('token=' + encodeURIComponent(state.token));
    return origin + path + (keep.length ? '?' + keep.join('&') : '') + (hash ? '#' + hash : '');
  };
  // A link to this node, as sent to a zone: one under this page's own origin made relative, so it
  // names the node as the node names itself whatever name the page was opened under (localhost, a
  // tunnel name), and without any sign-in a saved copy still carries (the node drops those too;
  // a sign-in is never data)
  const nodeRel = (u) => {
    if (typeof u !== 'string') return u;
    if (u.startsWith(location.origin + '/v1/')) u = u.slice(location.origin.length);
    if (!u.startsWith('/v1/')) return u;
    const [head, hash = ''] = u.split('#');
    const [path, query = ''] = head.split('?');
    const keep = query.split('&').filter((p) => p && !isTokenKey(p));
    return path + (keep.length ? '?' + keep.join('&') : '') + (hash ? '#' + hash : '');
  };
  const qOf = (t, fallback = {}) => ({ uri: t.track_id != null ? 'track:' + t.track_id : nodeRel(t.uri), track_id: t.track_id, artists: t.artists, page: t.page || null, ep_id: t.ep_id || (/^podcasts:track:((?!u-)[A-Za-z0-9_-]+)$/.exec(t.uri || '') || [])[1] || null, resume_ms: t.resume_ms || 0, title: t.title, artist: t.artist || fallback.artist || '', album: t.album || fallback.album || '', album_id: t.album_id || fallback.album_id || null, duration_ms: t.duration_ms || null, image: nodeRel(t.image || fallback.image || null) });
  // Library tracks by id, in order and with duplicates: the ones a page already loaded come
  // from the track cache, the rest are read four at a time (not one request per song at once).
  // (`onRead`: after each song read; null in place of one that is no longer in the library, 404. Any other error ends the read.
  // `fresh`: every one is asked for, as a song a page loaded can be gone from the library since)
  const readTracks = async (ids, signal, onRead, fresh = false) => {
    const libGen = state.libGen || 0;
    const out = fresh ? ids.map(() => null) : ids.map((id) => trackRead(id) || null);
    const need = [...new Set(ids.filter((id, k) => !out[k]))]; const got = new Map();
    const worker = async () => { while (need.length) { const id = need.shift(); got.set(id, await api('GET', `/library/tracks/${id}`, undefined, { signal }).catch((e) => (e && e.status === 404 ? null : Promise.reject(e)))); if (onRead) onRead(); } };
    await Promise.all(Array.from({ length: Math.min(4, need.length) }, worker));
    rememberTracks([...got.values()], libGen);
    return ids.map((id, k) => out[k] || got.get(id));
  };
  // Play a list of item songs from index k: library tracks, streamed items, or Spotify Connect.
  // (library songs: true once in, false when it failed and said so, as playTracks)
  const isSpotifyUri = (u) => /^spotify:/i.test(String(u || ''));
  const playSongs = async (songs, k = 0, how = 'replace', pf, anchorEl, fallback, o = {}) => {
    if (o.gen == null) o = { ...o, gen: navGen };
    if (o.start === undefined) o = { ...o, start: anchorEl && state.startAnchor && state.startAnchor.el === anchorEl ? state.startAnchor : null };
    // (Spotify Connect plays on Spotify's own device: in no zone's turn, with the number of its own press
    // even when the zone in use has changed since, and not waited for: its device list may take long.
    // false: nothing went into a queue)
    const slice = songs.slice(k);
    const connect = !!(pf && pf.mode === 'connect');
    const spOnly = connect ? slice.filter((t) => t.track_id == null && isSpotifyUri(t.uri)).length : 0;
    // (a link's or post's card is no song: not counted)
    const skipped = slice.filter((t) => !t.card && t.track_id == null && (!t.uri || (connect && !isSpotifyUri(t.uri)))).length;
    const add = how === 'next' || how === 'end';
    const first = songs[k];
    // (a page's Play or Shuffle starts from the songs that play; discovery when none does)
    const playsDirectly = (t) => !!(t && (t.track_id != null || (t.uri && (!connect || isSpotifyUri(t.uri)))));
    const discTarget = o.fromSelect ? slice.find((t) => !t.card && t.track_id == null && t.page && (!t.uri || (connect && !isSpotifyUri(t.uri)))) : first;
    // (with Spotify Connect also a song with another service's address, one that isn't connected: the node looks for it on Spotify)
    const rowDiscover = !!(discTarget && discTarget.track_id == null && discTarget.page && (!discTarget.uri || (connect && !isSpotifyUri(discTarget.uri))) && (o.row || !slice.some(playsDirectly)));
    if (o.row && first && !playsDirectly(first) && !rowDiscover && songs.length > 1) {
      toast('This song doesn’t play on your services', 'error');
      return false;
    }
    // (nothing of the library's in it: refused before it takes a number or a turn, so it calls off no Play still being read)
    if (connect && add && !slice.some((t) => t.track_id != null) && slice.some((t) => t.uri)) return spotifyNoQueue(o);
    if (connect) {
      const on = slice.filter((t) => isSpotifyUri(t.uri));
      const head = slice.find(playsDirectly);
      if (!add && !rowDiscover && on.length && head && isSpotifyUri(head.uri)) {
        const p = spotifyPlay((o.shuffle ? shuffleFrom(on) : on).map((t) => t.uri), anchorEl, o.ask || askQueue(zoneOf(o), false), o.fromSelect ? { ...o, left: slice.length - on.length } : {});
        if (o.fromSelect) o.ref.connect = p;
        return false;
      }
    }
    const list = slice.filter((t) => t.track_id != null || (t.uri && !connect));
    if (!rowDiscover && !list.length) {
      toast('Nothing here plays on your services', 'error');
      return false;
    }
    // (check the zone before entering its turn or reading library tracks)
    if (!onBrowser(o) && !rowDiscover && (list.every((t) => t.track_id != null) || ytLeftOut(list.map((t) => qOf(t, fallback)), o) < list.length) && !needZone(zoneOf(o), { play: true, gen: o.gen, ref: o.ref })) return false;
    // (the press's number, before any song is read: queueAsks)
    // (a number from another zone that is stale on This browser stays stale here: ownAsk)
    { const z = onBrowser(o) ? BROWSER : zoneOf(o); const a = ownAsk(o, z); if (a !== o.ask) o = { ...o, ask: a || askQueue(z, how !== 'replace' && how !== 'now') }; }
    // (a node zone's turn first: the library read and the finding wait inside it, and it goes to the
    // zone it was asked on)
    if (!onBrowser(o) && !o.turn) return withTurn(state.zone, o, (o2) => playSongs(songs, k, how, pf, anchorEl, fallback, o2));
    if (rowDiscover) {
      // A song only known by its link: the resolver finds where it plays (with the mode asked for, and
      // where it was asked: next, at the end, or in place of the queue)
      const left = o.fromSelect ? slice.length - 1 : 0;
      const ownDiscLeft = !o.discLeft;
      const discLeft = o.discLeft || [
        ...(o.leftOut ? [o.leftOut] : []),
        ...(left ? [add ? countOf(left, 'songs') : `${countOf(left, 'songs')} that can’t join this queue`] : []),
      ];
      const ok = await discoverPlay({ uri: discTarget.page, page: discTarget.page, title: discTarget.title, artist: discTarget.artist, image: discTarget.image }, null, anchorEl, { ...o, how, left, discLeft, ...(add && discLeft.length ? { quiet: true } : {}) });
      if (ownDiscLeft && ok && discLeft.length && (add || !overtaken(o.ask))) {
        const msg = `${discLeft.join(', ')} left out`;
        toast(add ? `${how === 'next' ? 'Playing next' : 'Added to queue'} (${msg})` : msg);
      }
      return ok;
    }
    // (o.leftOut: what the caller left out before, said in the same toast as what was added)
    const leftParts = [
      ...(!o.discLeft && o.leftOut ? [o.leftOut] : []),
      ...(spOnly ? [`${countOf(spOnly, 'songs')} only on Spotify`] : []),
      ...(skipped ? [`${countOf(skipped, 'songs')} that can’t join this queue`] : []),
    ];
    let addedCount = list.length;
    let ok = false;
    // (songs still to read for a new queue: the Play pressed spins from now, readWait. Shuffle names
    // no song under "Starting on…": a random one starts, not the first. In a mixed list its library songs are read too)
    const lib = list.filter((t) => t.track_id != null);
    const unread = lib.some((t) => !trackRead(t.track_id));
    const reads = how === 'replace' && unread;
    // (This browser's too are read in its own turn, so a switch of zone while they are read can't
    // send them to the zone switched to; before, they went there)
    if (reads && !o.turn) return withTurn(BROWSER, o, (o2) => playSongs(songs, k, how, pf, anchorEl, fallback, o2));
    // (every add on This browser stays on This browser across the readTracks microtask, even when all songs are cached)
    if (onBrowser(o) && !o.turn) o = { ...o, turn: hereTurn() };
    const rw = reads || (unread && onBrowser(o)) ? readWait(zoneOf(o), o.shuffle ? '' : list[0].title || '', o.turn && o.turn.signal, 20, !reads) : null;
    try {
      const read = new Map((await readTracks(lib.map((t) => t.track_id), rw ? rw.signal : o.turn && o.turn.signal, rw ? rw.read : null)).filter((t) => t && t.id != null).map((t) => [String(t.id), t]));
      // (songs removed from the library since the page was read are passed over, and said. The very song that was
      // pressed gone: nothing starts, never the next one in its place)
      const still = list.filter((t) => t.track_id == null || read.has(String(t.track_id)));
      const pressedGone = o.row && first === list[0] && still[0] !== first;
      if (!still.length || pressedGone) {
        // (when other songs were left out too, every reason is said: "None of these…" alone hid that some
        // only play on Spotify or can't join this queue)
        const gone = pressedGone ? 'This song isn’t in the library any more'
          : leftParts.length ? `${add ? 'Nothing added' : 'Nothing to play'}: ${[...leftParts, `${countOf(list.length, 'songs')} no longer in the library`].join(', ')}`
            : slice.length === 1 ? 'This song isn’t in the library any more' : 'None of these songs is in the library any more';
        if (add || !overtaken(o.ask)) toast(gone, 'error');
        return false;
      }
      addedCount = still.length;
      if (still.length < list.length) leftParts.push(`${countOf(list.length - still.length, 'songs')} no longer in the library`);
      const keep = () => { if (rw && !(how === 'replace' && onBrowser(o) && !lastAsked(BROWSER, o.ask))) rw.keep(); };
      if (lib.length === list.length) {
        const tr = still.map((t) => read.get(String(t.track_id)));
        const callOpt = add && leftParts.length ? { ...o, quiet: true } : o;
        keep();
        ok = await (how === 'replace' ? playTracks(tr, true, 'end', callOpt) : playTracks(tr, false, how, callOpt));
      } else {
        // In a mixed queue a library row has track_id, not a provider URI.
        // Keep every playable row (and duplicates) in its original position.
        let items = still.map((t) => qOf(t, fallback));
        const yt = ytLeftOut(items, o);
        const ytAll = yt > 0 && yt === items.length;
        if (yt > 0 && !ytAll) {
          items = items.filter((q) => !ytOf(q.uri));
          leftParts.push(`${countOf(yt, 'YouTube items')} only ${hereOnly()}`);
          addedCount = items.length;
        }
        const callOpt = add && leftParts.length && !ytAll ? { ...o, quiet: true } : o;
        keep();
        ok = await (how === 'replace' ? playSourceItems(items, true, 'end', callOpt) : playSourceItems(items, false, how, callOpt));
      }
    } catch (e) { if (add || !overtaken(o.ask)) toast(e.message, 'error'); return false; } finally { if (rw) rw.drop(); }
    const leftMsg = leftParts.length ? `${leftParts.join(', ')} left out` : '';
    if (ok && leftParts.length) {
      if (o.discLeft) o.discLeft.push(...leftParts);
      else if (!o.quiet && (add || !overtaken(o.ask))) toast(add ? `${addedCount === 1 ? (how === 'next' ? 'Playing next' : 'Added to queue') : `${countOf(addedCount, 'songs')} added`} (${leftMsg})` : leftMsg);
    }
    return ok;
  };
  const copyLink = (path) => copyWithToast(location.origin + path);
  // Phone mode's page is served by the phone itself (127.0.0.1, and its /v1 only with the app's key):
  // a link to one of its pages opens nowhere else, so menus there have no Copy link for it
  const pageLinks = () => !phoneMode();
  // Your collections, read when none are known yet (`again`: read even so); a read that fails keeps
  // the list as it was and is remembered (state.playlistsFailed), so the picker can tell it apart
  // from having none
  // One rule for the kept list: only an answer to askPlaylists replaces it, in the order they were asked. A change
  // made here shows at once (editPlaylists), and an answer asked for before it may not know it, so that one asks again
  const PL_READ_MS = 15000;
  let playlistsAsked = 0; let playlistsKept = 0; let playlistsChanged = 0;
  const askPlaylists = async () => {
    const seq = ++playlistsAsked; const cut = new AbortController();
    const why = cut.signal.why = new Error(`Couldn’t load your collections: ${phoneMode() ? 'this phone' : 'the node'} didn’t answer in time.`);
    // (15 s without an answer. One that has begun gets a minute more: a long list on a slow line isn't cut off)
    let limit = setTimeout(() => cut.abort(why), PL_READ_MS); const begun = () => { clearTimeout(limit); limit = setTimeout(() => cut.abort(why), 60000); };
    let list; try { list = await api('GET', '/playlists', undefined, { signal: cut.signal, onHeaders: begun }); } finally { clearTimeout(limit); }
    if (signedOut() || accountForgotten) return undefined;
    if (seq < playlistsKept) return undefined; // (a later answer is in)
    if (seq < playlistsChanged) return askPlaylists();
    playlistsKept = seq; state.playlists = list; state.playlistsFailed = false; return undefined;
  };
  // (with no list kept there is nothing to change: a list made up from none would pass for all of them. One read and empty is kept)
  const editPlaylists = (change) => { playlistsChanged = ++playlistsAsked; if (state.playlists.length || (playlistsKept > 0 && !state.playlistsFailed)) state.playlists = change(state.playlists); };
  // A collection made here (new, imported, saved from the queue): in the kept list at once, then the list is read again. When that
  // read fails the collection is still made, so it isn't said to have failed (said so, people made it twice)
  const keepMade = (made) => { if (made && !signedOut() && !accountForgotten) editPlaylists((l) => [made, ...l.filter((p) => p.id !== made.id)]); };
  const collectionMade = async (made) => { if (signedOut() || accountForgotten) return; keepMade(made); await readPlaylists(true); };
  const playlistWriteSeq = () => ++playlistsAsked;
  // (collections whose sharing (`vis:<id>`) or deletion (`del:<id>`) is under way: the page can be drawn again meanwhile)
  const plBusy = new Set();
  const applyPlaylistSummary = async (plId, seq, summary) => {
    const cur = summary ? state.playlists.find((x) => x.id === plId) : null;
    if (cur) {
      // (a list read or edit after this add started that already holds a newer summary — e.g. a later removal — stays)
      if ((seq < playlistsChanged || seq < playlistsKept) && cur.updated_at != null && summary.updated_at != null && cur.updated_at > summary.updated_at) return;
      // (a rename or edit made after this add started keeps its newer name and description)
      const next = { ...summary };
      if (seq < playlistsChanged || seq < playlistsKept) {
        next.name = cur.name;
        if ('description' in cur) next.description = cur.description; else delete next.description;
      }
      editPlaylists((l) => l.map((x) => (x.id === plId ? next : x)));
    } else await readPlaylists(true);
  };
  const readPlaylists = async (again) => {
    if (state.playlists.length && !again) return;
    const seq = playlistsAsked + 1; // (askPlaylists takes it)
    try { await askPlaylists(); } catch { if (!signedOut() && !accountForgotten && seq > playlistsKept) state.playlistsFailed = true; }
  };
  // The ⋯ menu, the same on a page's hero and on every song row.
  // "Add to playlist…" (UX review #3): one dialog instead of every playlist in the menu: a search
  // field, "New playlist" first, then your playlists, most recently changed first.
  // On a phone the heading takes the first focus, not the search field (showFieldDialog): a list
  // that is usually one tap.
  // With no collection yet there is nothing to find: the field names the new one. New collection
  // says the name it gets when nothing is typed (the title of what is being added), also beside
  // collections you have, so a tap never makes one under a name it didn't show (the selection
  // bar's generic default, 'New collection', keeps the row plain).
  // When your collections could not be read, an empty list is not "none yet": the picker says they
  // didn't load, with a Try again that reads them again in place.
  // Each collection shows its own art (covers or initials, as on Home and Collections), so the
  // one you mean is found by sight, not only by reading every name.
  const playlistPicker = (add, newName, makeNew, opts = {}) => {
    if (signedOut() || accountForgotten) return Promise.resolve(undefined);
    return new Promise((resolve) => {
    const d = document.createElement('dialog'); d.className = 'dialog';
    const unread = () => !state.playlists.length && state.playlistsFailed;
    const first = () => !state.playlists.length && !state.playlistsFailed;
    const field = () => (first() ? 'Name the new collection' : 'Find a collection');
    d.innerHTML = `<h2>Add to collection</h2><input class="input" id="ppq" placeholder="${field()}" aria-label="${field()}" autocomplete="off"><p class="muted small hfail" id="ppfail" role="alert"${unread() ? '' : ' hidden'}>Your collections didn’t load. <button class="btn sm again" type="button" data-ppretry>Try again</button></p><div class="list compact picker" id="pplist"></div><div class="dialog-actions"><button class="btn ghost" data-ppclose>Cancel</button></div>`;
    document.body.appendChild(d);
    const tr = { open: () => d.open, close: (fromBack) => done(fromBack) };
    // (`then`: the pick's work, started once the dialog is closed; the picker settles when that work
    // has, so the control that opened it shows the add's progress, not the time spent choosing)
    const done = (fromBack, then) => { const k = transients.indexOf(tr); if (k >= 0) transients.splice(k, 1); if (d.open) { if (d.close) d.close(); else d.removeAttribute('open'); } d.remove(); if (fromBack !== true) popTransient(); resolve(then ? then() : undefined); };
    transients.push(tr); pushTransient();
    const check = opts && opts.check && Object.keys(opts.check).length ? opts.check : null;
    const hasSet = new Set();
    let curList = [];
    // (the name New collection makes with nothing typed: when you already have a collection of that
    // name, the next free number, "Song 2", so a tap beside "Song · already in it" doesn't make a
    // second "Song" that can't be told apart on Collections. A name holds 100 characters, as
    // PLAYLIST_NAME_MAX in pm-pubky: a long title is cut so that its number still fits)
    const freeName = () => {
      if (newName === 'New collection') return newName;
      const have = new Set(state.playlists.map((p) => String(p.name || '').trim().toLowerCase()));
      let name = newName;
      for (let n = 2; have.has(name.trim().toLowerCase()); n++) { const end = ` ${n}`; name = [...newName.trim()].slice(0, 100 - end.length).join('').trimEnd() + end; }
      return name;
    };
    const draw = () => {
      const q = $('#ppq', d).value.trim().toLowerCase();
      const list = [...state.playlists].sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0)).filter((p) => !q || p.name.toLowerCase().includes(q));
      curList = list; const dflt = freeName();
      // (unread: New collection only once a name is typed; with nothing typed it would make one
      // named after the song, maybe beside one you already have)
      $('#pplist', d).innerHTML = (unread() && !q ? '' : `<button class="list-row" data-ppnew>${icon('plus')}<div class="grow"><div class="name">New collection${q ? `: “${esc($('#ppq', d).value.trim())}”` : newName !== 'New collection' ? `: “${esc(dflt)}”` : ''}</div></div></button>`) + list.map((p, k) => `<button class="list-row" data-ppi="${k}">${mosaic(p.covers, p.name, 'pl-thumb')}<div class="grow"><div class="name">${esc(p.name)}</div><div class="sub">${plCount(p)}${hasSet.has(p.id) || (check && p.already_has) ? '<span data-pphas> · already in it</span>' : ''}</div></div></button>`).join('');
      if ($('[data-ppnew]', d)) $('[data-ppnew]', d).onclick = () => { const name = $('#ppq', d).value.trim() || dflt; done(undefined, () => makeNew(name)); };
      $$('[data-ppi]', d).forEach((b) => b.onclick = () => { const pl = list[Number(b.dataset.ppi)]; done(undefined, () => add(pl)); });
    };
    const refreshHas = () => {
      if (!check || !state.playlists.length) return;
      const qs = new URLSearchParams(Object.entries(check).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)])).toString();
      if (!qs) return;
      api('GET', `/playlists?${qs}`).then((got) => {
        if (!d.isConnected || !Array.isArray(got)) return;
        hasSet.clear();
        for (const p of got) if (p && p.already_has) hasSet.add(p.id);
        $$('[data-ppi]', d).forEach((b) => {
          const pl = curList[Number(b.dataset.ppi)];
          const sub = $('.sub', b);
          if (!pl || !sub) return;
          const want = hasSet.has(pl.id) || !!pl.already_has;
          const cur = $('[data-pphas]', sub);
          if (want && !cur) sub.insertAdjacentHTML('beforeend', '<span data-pphas> · already in it</span>');
          else if (!want && cur) cur.remove();
        });
      }, () => {});
    };
    $('#ppq', d).oninput = draw; draw(); refreshHas();
    // (the line goes once they are read; the focus then goes to the list's first row, unless it was
    // moved while the read was out: typing in the field, a Space or Enter would press that row (on
    // New collection, the redrawn one keeps it).
    // Still unread: the line says so again, so a screen reader hears that the retry failed. The
    // press runs through busy(): a second press while it reads is dropped, the focus stays on it.)
    $('[data-ppretry]', d).onclick = async (e) => {
      const b = e.currentTarget;
      await readPlaylists(true);
      if (!d.isConnected) return;
      const lost = [b, document.body, null].includes(document.activeElement); const onNew = !!document.activeElement && document.activeElement.matches('[data-ppnew]');
      if (unread()) { const t = $('#ppfail', d).firstChild; t.data = ''; setTimeout(() => { t.data = 'Your collections still didn’t load. '; }, 50); return; }
      $('#ppq', d).placeholder = field(); $('#ppq', d).setAttribute('aria-label', field());
      $('#ppfail', d).hidden = true; draw(); refreshHas();
      if (lost) ($('[data-ppi]', d) || $('[data-ppnew]', d)).focus(); else if (onNew) $('[data-ppnew]', d).focus(); // (redrawn: its new self)
    };
    $('[data-ppclose]', d).onclick = () => done();
    d.addEventListener('cancel', (e) => { e.preventDefault(); done(); });
    d.addEventListener('keydown', (e) => {
      // (the arrows of an input method choose its word)
      if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || e.isComposing || e.keyCode === 229) return;
      const inp = $('#ppq', d);
      const list = [...(!$('#ppfail', d).hidden ? [$('[data-ppretry]', d)].filter(Boolean) : []), ...$$('#pplist button', d)];
      if (!list.length) return;
      const cur = document.activeElement;
      if ((cur === inp || cur === $('h2', d)) && e.key === 'ArrowDown') { e.preventDefault(); list[0].focus(); return; }
      const i = list.indexOf(cur); if (i < 0) return;
      e.preventDefault();
      if (e.key === 'ArrowUp') { if (i === 0) inp.focus(); else list[i - 1].focus(); }
      else if (i < list.length - 1) list[i + 1].focus();
    }, true);
    const submit = () => {
      const q = $('#ppq', d).value.trim();
      const rows = $$('[data-ppi]', d); const newBtn = $('[data-ppnew]', d);
      if (unread() && !q) { const r = $('[data-ppretry]', d); if (r) r.focus(); return; }
      const same = q ? rows.filter((r) => ($('.name', r)?.textContent || '').trim().toLowerCase() === q.toLowerCase()) : [];
      if (same.length === 1) { same[0].click(); return; }
      if (!rows.length && newBtn) { newBtn.click(); return; }
      const to = same[0] || rows[0] || newBtn; if (to) to.focus();
    };
    showFieldDialog(d, $('#ppq', d), { submit });
  }); };
  // (what a list of rows is called: an album or a link among them makes it items)
  const rowsNoun = (rows) => (rows.some((t) => t && (t.card || t.canTag || t.kind === 'album' || t.kind === 'artist')) ? 'items' : 'songs');
  // What Add to collection… sends for a list of rows. All library songs go by their ids. In a mixed list each
  // row goes by its address, so the collection keeps the list's order; a library song without an address goes
  // by its id and stays on this node (stayNote), and a row with neither is left out, which the toast says.
  const collectionItems = (rows, fallbackUri = null) => {
    const list = (rows || []).filter(Boolean); const inLib = (t) => t.track_id != null;
    const pid = (t) => (typeof t.id === 'number' ? trackPageId(t) : String(t.id || '')); // (a row of the library itself has its number)
    const at = (t) => (pid(t) && uriOf('song', pid(t))) || '';
    const web = (u) => (u && /^(?:https?|pubky):\/\//.test(u) ? u : '');
    const canon = (u) => { const w = web(u); if (w) return w; const id = u && npPageId(u); return (id && uriOf('song', id)) || ''; };
    // (a library song's address is its match, or in a collection what the collection has; not its `page`, which can be the node's own library:track:<n>)
    const addr = (t) => (inLib(t) ? (/^https?:/.test(at(t)) ? at(t) : '') : web(t.page) || web(t.url) || itemWebUri(t, t.kind || 'song') || canon(t.url) || at(t)) || null;
    const allLib = list.every(inLib); const byId = (t) => inLib(t) && (allLib || !addr(t));
    const trackIds = list.filter(byId).map((t) => t.track_id);
    const rowUris = list.filter((t) => !byId(t)).map(addr).filter(Boolean);
    const alone = !trackIds.length && !rowUris.length && !!fallbackUri; // (the page itself: an album whose songs have no address)
    const uris = alone ? [fallbackUri] : rowUris;
    const goes = list.filter((t) => byId(t) || addr(t)); const left = alone ? [] : list.filter((t) => !byId(t) && !addr(t));
    const stay = stayNote(goes.map((t) => ({ local: byId(t) && !/^https?:/.test(at(t)) })));
    const skip = left.length ? `${stay ? ' ' : '. '}${countOf(left.length, rowsNoun(left))} ${left.length === 1 ? 'has' : 'have'} no address yet and ${left.length === 1 ? 'was' : 'were'} left out.` : '';
    return { trackIds, uris, added: trackIds.length + uris.length, skipped: left.length, noun: alone ? 'items' : rowsNoun(goes), note: stay + skip };
  };
  const postColBody = (col, extra = {}) => ({
    ...extra,
    ...(col.trackIds.length ? { track_ids: col.trackIds } : {}),
    ...(col.uris.length ? { uris: col.uris } : {}),
  });
  const addCollectionItems = async (pl, col, fromSelect = false) => {
    const d = await postPlaylistItems(pl.id, postColBody(col));
    const to = pl.name ? `“${pl.name}”` : 'collection';
    const head = !fromSelect && col.added === 1 && !col.skipped ? `Added to ${to}` : `${countOf(col.added, col.noun)} added to ${to}`;
    toast(head + alreadyNote(d, col.added) + col.note, '', openCollectionAct(pl));
  };
  const createCollectionWith = async (name, col) => {
    const d = await api('POST', '/playlists', postColBody(col, { name }));
    await collectionMade(d && d.summary);
    toast(`Created “${d && d.summary && d.summary.name ? d.summary.name : name}”${col.note}`, '', openCollectionAct(d && d.summary));
  };
  // Check whether a library track lacks a canonical identity, asking the node so a track removed
  // since it was cached (404) is reported as gone; other read failures stay silent, no answer in 15 s too:
  // then what is kept of the song counts.
  const canReadLibraryTrack = () => can('library') && (offers('library') || phoneMode());
  const trackCheck = async (tid) => {
    if (!canReadLibraryTrack()) {
      const cached = state.trackCache.get('track:' + tid);
      return { local: !!(cached && !trackHasId(cached)), gone: false };
    }
    const cut = new AbortController(); const limit = setTimeout(() => cut.abort(), PL_READ_MS);
    const libGen = state.libGen || 0;
    try {
      const t = await api('GET', `/library/tracks/${encodeURIComponent(tid)}`, undefined, { signal: cut.signal });
      if (t) rememberTracks([t], libGen);
      return { local: !!(t && !trackHasId(t)), gone: false };
    } catch (e) {
      if (e && e.status === 404 && !isOffline()) {
        state.trackCache.delete('track:' + tid);
        return { local: false, gone: true };
      }
      const cached = state.trackCache.get('track:' + tid);
      return { local: !!(cached && !trackHasId(cached)), gone: false };
    } finally { clearTimeout(limit); }
  };
  // Open the collection picker for one library song, using createCollectionWith so New collection
  // shares the kept list (collectionMade) and the track identity check.
  const pickTrackCollection = async (tid, title, { skipRead = false, uri = null } = {}) => {
    const gen = navGen;
    const npEl = $('#nowplaying');
    const npWasOpen = !!(npEl && !npEl.hidden);
    const og = npOpenGen;
    const stale = () => gen !== navGen || signedOut() || accountForgotten || (npWasOpen && (npEl.hidden || npOpenGen !== og));
    const playlistsP = skipRead ? Promise.resolve() : readPlaylists();
    // (and whether collections go to a homeserver, for stayNote: asked alongside, each read ends in 15 s)
    const [info] = await Promise.all([trackCheck(tid), pubkyUser()]);
    if (stale()) return;
    if (info.gone) { toast('This song isn’t in the library any more', 'error'); return; }
    await playlistsP;
    if (stale()) return;
    const tracks = [{ id: tid, local: info.local, title }];
    const col = { trackIds: [tid], uris: [], note: stayNote(tracks) };
    const check = { has_track_id: tid, ...(uri && /^(?:https?|pubky):\/\//.test(uri) ? { has_uri: uri } : {}) };
    return playlistPicker((pl) => addToPlaylist(pl, tracks), title || 'New collection', async (name) => {
      try { await createCollectionWith(name, col); } catch (e) { toast(e.message, 'error'); }
    }, { check });
  };
  // (a collection's links and posts can't be tagged; an album among them, a listener's, can)
  const canBeTagged = (rows) => (rows || []).filter((t) => !t.card || t.canTag);
  // The ⋯ a menu opens at. When the page was drawn again since the press (a late answer), the new one: the page's
  // own by its id, a song's on that same song's row (its number, address or page: the address can change when it is
  // known where the song plays), never by its name or place alone: another song may be there. None on screen: the old one
  const liveMore = (b) => {
    if (!b || b.isConnected) return b;
    if (b.id) return $(`#${CSS.escape(b.id)}`, main) || b;
    const sec = b.closest('.section[id], [id][data-list], #plsongs, #pllocal, #shsongs, #isongs, #smsongs, #sresults, #favsongs, #favother, #mmlist, #tagbody, #hsfull, .list.queue, [data-skind]');
    const scope = !sec ? main
      : sec.id ? $(`#${CSS.escape(sec.id)}`, main)
      : sec.dataset.skind ? $(`[data-skind="${CSS.escape(sec.dataset.skind)}"]`, main)
      : sec.dataset.list ? $(`[data-list="${CSS.escape(sec.dataset.list)}"]`, main)
      : sec.classList.contains('queue') ? $('.list.queue', main)
      : null;
    if (!scope) return b;
    const row = b.closest('.srow, .track, [data-qrow], [data-ditem], .mrow');
    if (!row) return b;
    const oldRoot = sec || row.parentElement;
    if (!oldRoot) return b;
    const pickCopy = (sel, rowSel, sameRow, keyName) => {
      const oldSame = $$(sel, oldRoot).filter((x) => !x.closest('[hidden], .filtered') && sameRow(x.closest(rowSel)));
      const newSame = $$(sel, scope).filter((x) => x.getClientRects().length && sameRow(x.closest(rowSel)));
      const idx = oldSame.indexOf(b);
      if (idx < 0 || idx >= newSame.length) return null;
      const keyOf = typeof keyName === 'function' ? keyName : (x) => x.dataset[keyName];
      if (newSame.length > oldSame.length && keyName) {
        const want = keyOf(b);
        return (want != null && want !== '' ? newSame.find((x) => keyOf(x) === want) : null) || newSame[idx];
      }
      return newSame[idx];
    };
    if (row.classList.contains('srow')) {
      const key = b.hasAttribute('data-cmore') ? 'cmore' : 'smore';
      const ids = (r) => [r.dataset.tid, r.dataset.suri, r.dataset.sid, r.dataset.card, r.dataset.np, $('[data-ssong]', r)?.getAttribute('href')];
      const was = ids(row);
      return pickCopy(`.srow [data-${key}]`, '.srow', (r) => !!r && ids(r).some((id, k) => id && !id.endsWith('undefined') && id === was[k]), key) || b;
    }
    if (row.classList.contains('track')) {
      const ids = (r) => [r.dataset.tid, r.dataset.np, $('[data-act="song"]', r)?.getAttribute('href')];
      const was = ids(row);
      return pickCopy('.track [data-act="more"]', '.track', (r) => !!r && ids(r).some((id, k) => id && !id.endsWith('undefined') && id === was[k]), (x) => x.closest('.track')?.dataset.i) || b;
    }
    if (row.hasAttribute('data-qrow')) {
      const qId = $('[data-qid]', row)?.dataset.qid;
      const qLabel = ($('.name', row)?.textContent || '') + '\0' + ($('.sub', row)?.textContent || '');
      return pickCopy('[data-qrow] [data-qmore]', '[data-qrow]', (r) => !!r && (qId ? $('[data-qid]', r)?.dataset.qid === qId : !$('[data-qid]', r) && (($('.name', r)?.textContent || '') + '\0' + ($('.sub', r)?.textContent || '')) === qLabel), 'qmore') || b;
    }
    if (row.hasAttribute('data-ditem')) {
      const dUri = row.dataset.uri;
      const dName = $('.name', row)?.textContent || '';
      return pickCopy('[data-ditem] [data-dmore]', '[data-ditem]', (r) => !!r && (dUri ? r.dataset.uri === dUri : !r.dataset.uri && ($('.name', r)?.textContent || '') === dName), 'dmore') || b;
    }
    if (row.classList.contains('mrow')) {
      const mPath = row.dataset.mpath;
      const mPlay = $('[data-mplay]', row)?.dataset.mplay;
      return pickCopy('.mrow [data-mmore]', '.mrow', (r) => !!r && (mPath ? r.dataset.mpath === mPath : !!mPlay && $('[data-mplay]', r)?.dataset.mplay === mPlay), 'mmore') || b;
    }
    return b;
  };
  liveMenuAnchor = liveMore;
  const colCheckFor = (col, single = null) => (single && colCheckOf(single))
    || (col.trackIds.length === 1 && !col.uris.length ? { has_track_id: col.trackIds[0] }
      : col.uris.length === 1 && !col.trackIds.length ? { has_uri: col.uris[0] } : null);
  const itemMenu = async (anchorEl, o) => {
    const gen = navGen; const pressed = anchorEl;
    const pick = takeMenuPick(pressed);
    await pubkyUser();
    if (offers('collections')) await readPlaylists();
    if (gen !== navGen || signedOut() || accountForgotten) { clearMenuPick(pressed, pick); return; }
    anchorEl = liveMore(anchorEl);
    if (!anchorEl || !anchorEl.isConnected) { clearMenuPick(pressed, pick); return; }
    if (anchorEl !== pressed && anchorEl._itemMenuOpts) o = anchorEl._itemMenuOpts();
    const col = collectionItems(o.songs, o.uri);
    const trackIds = (o.songs || []).filter((t) => t && t.track_id != null).map((t) => t.track_id); // (every library song of the list)
    const single = (o.songs || []).length === 1 ? o.songs[0] : null;
    // What only a song's menu has (its Download, Bookmarks, Start radio, its page, Edit song info…, Remove from library):
    // an album, artist or collection page with one song keeps its own menu (o.kind), as with two;
    // before, those acted on that song under the album's name, beside the page's heart for the album
    const song = single && (!o.kind || o.kind === 'song') ? single : null;
    const singleFav = !!(song && songFav(song));
    // A song page's own ⋯ leaves Bookmarks to the heart beside it, as an album or artist page does:
    // one way to bookmark it. A song row's ⋯ keeps it.
    const heartEl = anchorEl.id === 'imore' ? $('#ifav') : null;
    const pageHeart = !!(heartEl && !heartEl.disabled && heartEl.getClientRects().length);
    // The page you are on: no "Go to" it
    const onThis = (kind, pid) => state.view === 'item' && state.viewArg && state.viewArg.kind === kind && (state.viewArg.id === pid);
    const addTo = async (pl) => { try { await addCollectionItems(pl, col); } catch (e) { toast(e.message, 'error'); } };
    // (a service's song can have neither a page nor an id here: nothing to tag, bookmark or keep in a collection; the rest of the menu stays)
    const songUri = song ? itemWebUri(song, 'song') : null;
    const rawTarget = o.target && (o.target.uri || o.target.track_id != null || o.target.album_id != null || o.target.artist_id != null) ? o.target : null;
    const tagTarget = rawTarget || (song ? songTagTarget(song) : /^\/album\/lib-\d+$/.test(o.path || '') ? { album_id: Number(o.path.split('-').pop()) } : /^\/artist\/lib-\d+$/.test(o.path || '') ? { artist_id: Number(o.path.split('-').pop()) } : o.uri && ['song', 'album', 'artist', 'track'].includes(o.kind || '') ? { uri: o.uri } : null);
    const unmatchedSong = !!((!o.kind || o.kind === 'song') && !o.uri && song && song.track_id != null && (!song.id || /^lib-\d+$/.test(String(song.id))));
    const identifyRun = o.identify || (unmatchedSong ? () => identifySongTrack(song.track_id, song) : null);
    // A library album with no MusicBrainz match: matched where its page's "Match" goes (its folder in
    // Confirm matches, else its songs' Match songs page), from Tag…'s dialog when it needs a match (the
    // dialog shows it only then), and from this menu when none of its songs is matched either (with one
    // matched: Wrong match?…, which lists them all)
    const matchAlbum = o.kind === 'album' && !o.uri && isOwner() && offers('library-admin') && trackIds.length && /^\/album\//.test(o.path || '')
      ? { label: 'Match this album', tracks: () => trackIds } : null;
    const albumUnmatched = !!matchAlbum && (o.songs || []).every((t) => !t.id || /^lib-\d+$/.test(String(t.id)));
    const liveBtn = () => liveMore(anchorEl);
    // A collection's ⋯ tags the songs in it; the collection itself is tagged by its page's + Tag… (which shares
    // it first). So this item and its dialog name the songs: before, both said "Tag…" and the dialog "Tag <collection>".
    const tagRows = !tagTarget && o.kind === 'playlist' ? canBeTagged(o.songs) : [];
    const tagCount = tagRows.length ? countOf(tagRows.length, rowsNoun(tagRows)) : '';
    const keepItemFocus = (fn) => keepMenuRowFocus(liveBtn(), { tid: song && song.track_id != null ? song.track_id : null }, fn);
    const colCheck = colCheckFor(col, song);
    const hasColCap = can('collections') || can('owner_music');
    const sourcesList = menuSourcesOf(song || (o.sources ? { ...o, sources: o.sources } : null));
    const extraItem = (it) => (it.run ? { ...it, run: () => keepItemFocus(it.run) } : it);
    showMenu(anchorEl, [{ title: songTitle(o) },
      // The row's own items (head: a collection row's Move up · Move down · Remove on a phone) right under its
      // name, as a Queue row's are: in view without a scroll. Below the song's own items, a song with two
      // artists put Remove from collection under the fold of a 360 px phone's sheet
      ...(o.extra || []).filter((it) => it.head).map(extraItem),
      // (a collection with nothing that plays: nothing to queue, as its Play can't be pressed)
      ...(o.noPlay ? [] : [
        { label: 'Play next', icon: 'playnext', run: () => (o.playNone ? o.playNone('next', liveBtn()) : playSongs(o.songs || [], 0, 'next', o.plays_from, liveBtn(), o.fallback)) },
        { label: 'Add to queue', icon: 'plus', run: () => (o.playNone ? o.playNone('end', liveBtn()) : playSongs(o.songs || [], 0, 'end', o.plays_from, liveBtn(), o.fallback)) },
      ]),
      ...(hasColCap && offers('collections') && col.added > 0 ? [{ label: 'Add to collection…', icon: 'playlist', run: () => keepItemFocus(() => {
        if (song && song.track_id != null) return pickTrackCollection(song.track_id, song.title || o.title, { skipRead: true, uri: songUri });
        return playlistPicker(addTo, o.title || 'New collection', async (name) => { try { await createCollectionWith(name, col); } catch (e) { toast(e.message, 'error'); } }, colCheck ? { check: colCheck } : {});
      }) }] : []),
      ...(canTag() && (tagTarget || tagRows.length) ? [{ label: tagCount ? `Tag ${tagCount}…` : 'Tag…', icon: 'tag', own: true, run: () => keepItemFocus(() => openTagDialog(tagTarget || tagRows, tagCount ? (o.title ? `${tagCount} in ${o.title}` : tagCount) : o.title || songTitle(o), { match: matchAlbum, onDone: redrawAfterTag() })) }] : []),
      ...(o.dl ? dlItem(o.dl.kind, o.dl.id, o.title, o.dl.sub, o.dl.online, o.dl.songs) : song && song.track_id != null ? dlItem('track', song.track_id, song.title, song.artist) : []),
      ...(o.svcDl ? svcDlItems(o.svcDl, o.title) : song ? svcDlItems(svcRefOf(song.uri), song.title) : []),
      ...(song && !pageHeart && (song.track_id != null || songUri || favRefsOf(song).length) && hasColCap && offers('bookmarks') ? [{ label: singleFav ? 'Remove from Bookmarks' : 'Add to Bookmarks', icon: singleFav ? 'bookmark-fill' : 'bookmark', run: () => keepItemFocus(async () => { try { const meta = favMeta({ title: song.title || o.title, artist: song.artist || o.artistName, image: song.image, kind: 'track', site: serviceOfUrl(songUri || '') }); const ok = singleFav ? await removeFavourites(removeFavRefsOf(song), true, false, meta) : await setFavourite(song.track_id != null ? { track_id: song.track_id } : { uri: songUri || favRefsOf(song)[0].uri }, true, true, false, meta); if (ok) { if (['favourites', 'item', 'smart', 'tag'].includes(state.view)) render(); else paintHearts(); } } catch (e) { toast(e.message, 'error'); } }) }] : []),
      // (as a song row's Start radio, trackMenu: the radio goes on for the zone whose queue the song
      // replaced, also when you switch zone while it is sent, and the toast then names that zone;
      // before, the zone switched to got the radio and the one playing the song had none)
      // The song itself plays in that zone, as from a Songs row: radio follows a zone's queue, so a
      // page that plays on a Spotify Connect device does not send it there (before: Spotify played
      // the song and the zone's radio went on beside it, saying similar music follows)
      ...(song && trackIds.length === 1 && !isBrowser() ? [{ label: 'Start radio', icon: 'radio', run: () => keepItemFocus(async () => { const zid = state.zone; try { if (await playSongs([song], 0, 'replace', null, liveBtn(), o.fallback) === false) return; await api('PUT', `/zones/${encodeURIComponent(zid)}/radio`, { on: true }); const zs = await api('GET', `/zones/${encodeURIComponent(zid)}`); state.zones[zs.id] = zs; const away = state.zone !== zid; toast(`Radio from “${single.title}”${away ? ` on ${zs.name || 'the other device'}` : ''}: similar music follows`); if (state.view === 'queue' && !away) render(); } catch (e) { toast(e.message, 'error'); } }) }] : []),
      ...(() => {
        if (!song) return [];
        const si = sourceItemOf(song);
        if (si) {
          const same = state.view === 'source-item' && state.viewArg && state.viewArg.source === si.source && state.viewArg.id === si.id;
          return same ? [] : [{ label: 'Go to song page', icon: 'compass', run: () => setView('source-item', si) }];
        }
        return song.id && !songSite(song) && !onThis('song', song.id) ? [{ label: 'Go to song page', icon: 'compass', run: () => setView('item', { kind: 'song', id: song.id }) }] : [];
      })(),
      ...(goArtists(o.credits) || (o.artistId ? [{ label: 'Go to artist', icon: 'artist', run: () => setView('item', { kind: 'artist', id: o.artistId }) }] : o.artistName ? [{ label: `Search “${o.artistName}”`, icon: 'artist', run: () => { search.value = o.artistName; runSearch(); } }] : [])),
      ...(o.albumId && !onThis('album', o.albumId) ? [{ label: 'Go to album', icon: 'disc', run: () => setView('item', { kind: 'album', id: o.albumId }) }] : []),
      // Where it opens elsewhere, one row: "Open in…" lists every site in a second menu; one site is a direct row
      ...(() => {
        const name = (v) => SERVICE_NAMES[v.source] || (v.label || '').split(' · ')[0] || (() => { try { return new URL(v.url).hostname.replace(/^www\./, ''); } catch { return 'the web'; } })();
        const outs = (o.openOn || []).filter((v) => webUrl(v.url));
        if (!outs.length) return [];
        if (outs.length === 1) return [{ label: `Open in ${name(outs[0])}`, icon: 'external', run: () => openWeb(outs[0].url) }];
        // (the second menu opens once this one's history entry is popped, so it gets its own Back step)
        return [{ label: 'Open in…', icon: 'external', run: () => { setTimeout(async () => { if (popPending) await popPending; const a = liveBtn(); showMenu(a.isConnected ? a : ($('#imore') || a), [{ title: 'Open in' }, ...outs.map((v) => ({ label: name(v), svc: srcSvc(v.source), run: () => openWeb(v.url) }))]); }, 0); } }];
      })(),
      ...(o.alsoHere && o.alsoHere.length ? [{ label: 'Also on…', icon: 'compass', run: () => { setTimeout(async () => { if (popPending) await popPending; const a = liveBtn(); showMenu(a.isConnected ? a : ($('#imore') || a), [{ title: 'Also on' }, ...o.alsoHere.map((x) => ({ label: x.label, svc: x.svc, run: () => o.switchTo(x.k) }))]); }, 0); } }] : []),
      ...(sourcesList.length >= 2 ? [{ label: 'Sources…', icon: 'zone', run: () => showSourcesSubmenu(liveBtn, song || o, sourcesList) }] : []),
      ...(o.extra || []).filter((it) => !it.out && !it.head).map(extraItem),
      // The owner's library: edit a song's info on the node (Your library › Node library); taking a song out is last
      ...(isOwner() && offers('library-admin') && song && song.track_id != null ? [{ label: 'Edit song info…', icon: 'notes', run: () => keepItemFocus(() => editTrackTags(song.track_id)) }] : []),
      ...(isOwner() && offers('library-admin') && /^\/album\/lib-\d+$/.test(o.path || '') ? [{ label: 'Rename album…', icon: 'disc', run: () => keepItemFocus(() => editAlbumTags(Number(o.path.split('-').pop()), o.title)) }] : []),
      ...(isOwner() && offers('library-admin') && identifyRun ? [{ label: 'Which song is this?…', icon: 'search', run: () => keepItemFocus(identifyRun) }] : []),
      // A library song's or album's match corrected: the Confirm matches view for its songs
      ...(albumUnmatched ? [{ label: `${matchAlbum.label}…`, icon: 'search', run: () => setView('identify', { tracks: trackIds.slice(0, 500) }) }]
        : isOwner() && offers('library-admin') && !identifyRun && trackIds.length && /^\/(song|album)\//.test(o.path || '') ? [{ label: 'Wrong match?…', icon: 'search', run: () => setView('identify', { fix: trackIds.slice(0, 500) }) }] : []),
      ...(o.path && pageLinks() ? [{ label: 'Copy link', icon: 'copy', run: () => copyLink(o.path) }] : []),
      // Library files only: services' songs are not the user's files
      ...(state.pubkyUser && trackIds.length && !phoneMode() ? [{ label: trackIds.length === 1 ? 'Copy to my homeserver' : `Copy ${countOf(trackIds.length, 'songs')} to my homeserver`, icon: 'upload', run: () => keepItemFocus(() => startUpload({ track_ids: trackIds })) }] : []),
      // What takes it out ends the menu (Remove from library, a caller's out item: Delete collection…),
      // as Clear queue ends Queue's own ⋯
      ...(isOwner() && offers('library-admin') && song && song.track_id != null ? [{ label: 'Remove from library', icon: 'trash', run: () => keepItemFocus(() => removeFromLibrary(song.track_id, song.title)) }] : []),
      ...(o.extra || []).filter((it) => it.out).map(extraItem),
    ], pick);
  };
  // One song row: title → song page, artist → artist page, album → album page, ⋯ = the item menu.
  // A collection item that doesn't play (a web page, a post): its Pinakes card in the list, with
  // Open instead of Play; filled in by fillCards (GET /v1/cards).
  // An import's line that matched nothing is a MusicBrainz search for its words: shown with its
  // words, and never asked of Pinakes (they are a private playlist's)
  const MB_SEARCH = 'https://musicbrainz.org/search?type=recording&query=';
  const mbSearchWords = (uri) => { if (!String(uri || '').startsWith(MB_SEARCH)) return null; try { return new URL(uri).searchParams.get('query') || null; } catch { return null; } };
  // A card's picture stands in a song's Play place (app.css .card-row > .thumb); in a list whose
  // songs show covers, an empty slot as wide as Play comes first and the picture is where the covers are
  const cardLead = (ic, covered) => `${covered ? '<span class="playslot" aria-hidden="true"></span>' : ''}<span class="thumb card-thumb" aria-hidden="true">${icon(ic)}</span>`;
  const searchRow = (t, k, opts, covered) => `<div class="list-row srow card-row${opts.rowClass ? ' ' + opts.rowClass(t, k) : ''}" data-srow="${k}" data-search><span class="num muted small">${opts.numbers === 'index' ? k + 1 : (t.no ?? k + 1)}</span>${cardLead('search', covered)}<div class="grow"><div class="name">${esc(t.title)}</div><div class="sub card-sub">Not matched to a song yet</div></div><a class="btn ghost sm" href="${esc(t.page)}" target="_blank" rel="noopener" aria-label="Find “${esc(t.title)}” on MusicBrainz">${icon('external')} Find on MusicBrainz</a>${opts.extra ? opts.extra(t, k) : ''}<button aria-haspopup="menu" aria-expanded="false" class="icon-btn" data-cmore="${k}" title="More" aria-label="${esc(rowWords.more(t.title))}">${icon('more')}</button></div>`;
  const albumCardRow = (t, k, opts, covered) => {
    const href = pathFor('item', { kind: 'album', id: 'lib-' + t.albumId });
    const sub = ['Album', t.artist, t.sub].filter(Boolean).join(' · ');
    const lead = `${covered ? '<span class="playslot" aria-hidden="true"></span>' : ''}<span class="thumbwrap">${rowMono(t.title)}<img class="thumb" src="${esc(imgSrc(`/v1/library/albums/${t.albumId}/cover`))}" alt="" loading="lazy" data-err="remove"></span>`;
    return `<div class="list-row srow card-row${opts.rowClass ? ' ' + opts.rowClass(t, k) : ''}" data-srow="${k}" data-albumcard="${esc(t.albumId)}"><span class="num muted small">${opts.numbers === 'index' ? k + 1 : (t.no ?? k + 1)}</span>${lead}<div class="grow"><div class="name">${esc(t.title)}</div><div class="sub">${esc(sub)}</div></div><a class="btn ghost sm"${hrefAttr(href)} data-calbum="${esc(t.albumId)}">${icon('disc')} Open album</a>${opts.extra ? opts.extra(t, k) : ''}<button aria-haspopup="menu" aria-expanded="false" class="icon-btn" data-cmore="${k}" title="More" aria-label="${esc(rowWords.more(t.title))}">${icon('more')}</button></div>`;
  };
  const cardRow = (t, k, opts, covered) => t.search ? searchRow(t, k, opts, covered) : (t.kind === 'album' && t.albumId != null) ? albumCardRow(t, k, opts, covered) : `<div class="list-row srow card-row${opts.rowClass ? ' ' + opts.rowClass(t, k) : ''}" data-srow="${k}" data-card="${esc(t.page)}"><span class="num muted small">${opts.numbers === 'index' ? k + 1 : (t.no ?? k + 1)}</span>${cardLead('compass', covered)}<div class="grow"><div class="name">${esc(t.title)}</div><div class="sub card-sub">Reading the page…</div></div>${webUrl(t.page) ? `<a class="btn ghost sm" href="${esc(webUrl(t.page))}" target="_blank" rel="noopener" aria-label="Open ${esc(t.title)} (new tab)">${icon('external')} Open</a>` : ''}${opts.extra ? opts.extra(t, k) : ''}<button aria-haspopup="menu" aria-expanded="false" class="icon-btn" data-cmore="${k}" title="More" aria-label="${esc(rowWords.more(t.title))}">${icon('more')}</button></div>`;
  // At most two at a time: the node's other calls (play, the zone) must not wait behind them
  const cardFallback = () => { const fb = document.createElement('span'); fb.className = 'thumb card-thumb'; fb.setAttribute('aria-hidden', 'true'); fb.innerHTML = icon('compass'); return fb; };
  const cardSlot = (row) => [...row.children].find((el) => el.classList.contains('card-thumb') || el.matches('img.thumb'));
  const fillCards = (box) => {
    const rows = $$('[data-card]', box); let next = 0;
    const one = async (row) => {
      const sub = $('.card-sub', row);
      for (let tries = 0; tries < 3; tries++) {
        let c; try { c = await api('GET', `/cards?uri=${encodeURIComponent(row.dataset.card)}`); } catch { break; }
        if (!row.isConnected) return;
        if (c.status === 'found' || (c.status === 'reading' && c.name)) {
          // (its buttons are named after it too: "More for Liner notes", not the address it had)
          if (c.name) { $('.name', row).textContent = c.name; const m = $('[data-cmore]', row); if (m) m.setAttribute('aria-label', rowWords.more(c.name)); const o = $('a[aria-label$="(new tab)"]', row); if (o) o.setAttribute('aria-label', `Open ${c.name} (new tab)`); $$('[data-wd]', row).forEach((b) => { const w = rowWords[b.dataset.wd]; if (w) b.setAttribute('aria-label', w(c.name)); }); }
          sub.textContent = [c.site, c.description].filter(Boolean).join(' · ');
          const img = webUrl(c.image);
          if (img && row.dataset.cardImg !== img) {
            row.dataset.cardImg = img;
            const slot = cardSlot(row);
            if (slot) {
              const el = document.createElement('img');
              el.className = 'thumb'; el.alt = ''; el.loading = 'lazy'; el.src = img;
              el.onerror = () => { if (el.isConnected) el.replaceWith(cardFallback()); };
              slot.replaceWith(el);
            }
          } else if (!img && row.dataset.cardImg) {
            delete row.dataset.cardImg;
            const slot = cardSlot(row);
            if (slot && slot.matches('img.thumb')) slot.replaceWith(cardFallback());
          }
        }
        if (c.status !== 'reading') { if (c.status === 'unknown') sub.textContent = 'A link'; return; }
        await new Promise((r) => setTimeout(r, 3000));
      }
      // Never read (or the node didn't answer): say what it is, not "Reading" for good
      if (row.isConnected && sub.textContent === 'Reading the page…') sub.textContent = 'A link';
    };
    const worker = async () => { while (next < rows.length) { const row = rows[next++]; if (row.isConnected) await one(row); } };
    worker(); worker();
  };
  // A song kept in more than one copy (#268: a homeserver copy, FLAC and MP3, hi-res and CD) is one row
  // that plays the best copy; a quiet "2 versions" in its second line opens the copies to choose from
  // (owner: "maybe have some indication or version chooser, very subtle").
  const versionMark = (t, k) => (Array.isArray(t.versions) && t.versions.length > 1 ? `<button class="lnk vmark" data-sver="${k}" aria-label="${t.versions.length} versions of ${esc(t.title)}: choose which to play" title="Choose which copy plays">${t.versions.length} versions</button>` : '');
  // The row's second line; with a marker, the words shrink to an ellipsis and the marker keeps its width
  // (none when it has nothing to say)
  const subLine = (html, mark) => (!html && !mark ? '' : mark ? `<div class="sub subv"><span class="subtext">${html}</span>${html ? '<span aria-hidden="true">·</span>' : ''}${mark}</div>` : `<div class="sub">${html}</div>`);
  const VERSION_FROM = { library: 'Your library', homeserver: 'Your homeserver' };
  const versionLabel = (v) => [VERSION_FROM[v.source] || v.source, v.format || (v.container || '').toUpperCase(), v.size_bytes ? fileSize(v.size_bytes) : ''].filter(Boolean).join(' · ');
  // (`data-np`: what the row plays, so the playing one is marked; `opts.oneArtist`: the album's songs
  // are all by its artist, said once in the header and not on every row)
  // (`opts.pageArtist`: an artist page's own { name, id }; a row credited to that artist alone says
  // only its album, as the page's title already says who; a row with other artists too keeps all its
  // credits. The page's artist is its name and, when both the credit and the page know one, its id:
  // another artist of the same name keeps the credit. A library row with only its flat credit
  // ('wait') says nothing of it until its structured read (showPageCredits): that read may name a
  // co-artist, or another artist of that name)
  const soleCredit = (c, page) => c.length === 1 && c[0].name === page.name && !(c[0].id && page.id && c[0].id !== page.id);
  const pageCredit = (t, page) => (!page || !page.name || !soleCredit(artistCredits(t), page) ? 'show' : creditsFlat(t) != null ? 'wait' : 'hide');
  // A song row's second line: its artists and album, and its versions marker
  const songSub = (t, k, opts) => {
    const credit = (t.artist || t.artists) && !opts.oneArtist ? pageCredit(t, opts.pageArtist) : 'hide';
    const album = t.album && opts.showAlbum !== false ? (t.album_id ? `<a class="lnk" data-salbum="${k}" href="${esc(pathFor('item', { kind: 'album', id: t.album_id }))}"${rowLinkTab()}>${esc(t.album)}</a>` : esc(t.album)) : '';
    const wait = credit === 'wait' ? `<span data-credit-track="${esc(creditsFlat(t))}" data-page-artist="${esc(opts.pageArtist.name)}" data-page-artist-id="${esc(opts.pageArtist.id || '')}"></span>` : '';
    return wait + subLine([credit === 'show' ? artistLinksHtml(t, rowLinkTab()) : '', album].filter(Boolean).join(' · '), versionMark(t, k));
  };
  const songNpKey = (t) => (t.track_id != null ? `track:${t.track_id}` : t.uri || '');
  // On phones a song row is one button (a tap plays it; its names don't take taps, app.css): its song,
  // artist and album links are not separate Tab stops there either (its ⋯ has their pages), in the
  // library's lists (.track) as in the others (.srow)
  const rowLinkTab = () => (shellMode() === 'phone' ? ' tabindex="-1"' : '');
  // Whether a song row's song is one of your favourites: by its library track, by its page (a
  // canonical URI) or by the URI its page id stands for — the three keys /favourites answers with
  // (the same three `itemMenu` uses for a single song, so the row and its ⋯ menu always agree).
  const songFav = (t) => isItemFaved(t);
  // A song row's buttons say which song they act on, as its heart does ("Play next" alone, read 40
  // times down a list, names none); the short tooltip stays
  const rowWords = { play: (title) => `Play ${title || 'this song'}`, next: (title) => `Play ${title || 'this song'} next`, add: (title) => `Add ${title || 'this song'} to the queue`, more: (title) => `More for ${title || 'this song'}`,
    // a queue or playlist row's own edits ("Move X up"); data-wd on a playlist row's button says which, so a link row's are renamed with its title (fillCards)
    up: (title) => `Move ${title || 'this song'} up`, down: (title) => `Move ${title || 'this song'} down`, unqueue: (title) => `Remove ${title || 'this song'} from the queue`, unlist: (title) => `Remove ${title || 'this song'} from this collection`, drag: (title) => `Drag ${title || 'this song'} to reorder (or Alt+↑/↓)` };
  const heartWords = (on, title) => `${on ? 'Remove' : 'Add'} ${title || 'this song'} ${on ? 'from' : 'to'} Bookmarks`;
  // A song row's heart, the heart a row on Songs has: filled when the song is bookmarked (shown
  // then without hover, on a touch screen too), an outline you reach by hovering the row with a
  // mouse. One click to bookmark where the ⋯ menu used to take two. It says which song it is for.
  const songHeart = (t, k) => `<button class="icon-btn heart${songFav(t) ? ' on' : ''}" data-sfav="${k}" aria-pressed="${songFav(t)}" title="${songFav(t) ? 'Remove from Bookmarks' : 'Add to Bookmarks'}" aria-label="${esc(heartWords(songFav(t), t.title))}">${icon(songFav(t) ? 'bookmark-fill' : 'bookmark')}</button>`;
  // The heart turned over without redrawing anything around it
  const setHeart = (b, on, title) => { b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); b.innerHTML = icon(on ? 'bookmark-fill' : 'bookmark'); b.title = on ? 'Remove from Bookmarks' : 'Add to Bookmarks'; b.setAttribute('aria-label', heartWords(on, title)); };
  // Under a song row's cover: the song's initials on its gradient, as the mini player and queue draw a
  // song without art, so a cover that doesn't load (a library without artwork: the album cover 404s)
  // leaves the monogram, not an empty slot with a lone badge in it. `badged`: the source badge sits in
  // the slot's lower left, so the initials move into the corner it leaves free.
  // A hero's picture (item and person pages) lies over its monogram, so a picture that fails to load (removed) leaves the monogram, as on the tiles
  const heroImg = (src, round) => `<img src="${esc(imgSrc(src))}" alt="" style="width:100%;border-radius:${round ? '50%' : '12px'}" data-err="remove">`;
  const rowMono = (title, badged, round) => { const h = hue(title); return `<span class="thumb mono${badged ? ' badged' : ''}${round ? ' round' : ''}" aria-hidden="true" style="background:linear-gradient(135deg, hsl(${h} 38% 30%), hsl(${(h + 40) % 360} 42% 18%))">${esc(initials(title))}</span>`; };
  // Where a song's title goes when a phone without a node has no page of it: its site (reusing phoneWebOnly),
  // plus non-library MusicBrainz/ISRC songs a collection already resolved as unplayable.
  const songSite = (t) => { const u = t && t.id ? uriOf('song', t.id) : null; return u && webUrl(u) && phoneWebOnly(u, { inLib: t.track_id != null || !!t.pending, unavailable: !!t.unavailable && t.track_id == null && !t.pending, kind: 'song' }) ? u : null; };
  const songRows = (songs, opts = {}) => { const covered = opts.covers === 'always' || (opts.covers !== false && songs.some((t) => !t.card && t.image)); return `<div class="list${opts.listClass ? ' ' + opts.listClass : ''}">${songs.map((t, k) => t.card ? cardRow(t, k, opts, covered) : `<div class="list-row clickable srow${opts.rowClass ? ' ' + opts.rowClass(t, k) : ''}${songNpKey(t) && songNpKey(t) === npUri() ? ' cur" aria-current="true' : ''}" data-srow="${k}"${songNpKey(t) ? ` data-np="${esc(songNpKey(t))}"` : ''}><span class="num muted small">${opts.numbers === 'index' ? k + 1 : (t.no ?? k + 1)}</span><button class="icon-btn" data-splay="${k}" title="Play from here" aria-label="${esc(rowWords.play(t.title))}">${icon('play')}</button>${opts.covers !== false && (t.image || covered) ? `<span class="thumbwrap">${rowMono(t.title, (opts.badge || !t.sources) && coverBadge(coverSvc(t)))}${t.image ? `<img class="thumb" src="${esc(imgSrc(t.image))}" alt="" loading="lazy" data-err="remove">` : ''}${t.sources && !opts.badge ? '' : coverBadge(coverSvc(t))}</span>` : ''}<div class="grow"><div class="name">${t.id ? `<a class="lnk" data-ssong="${k}" ${songSite(t) ? `href="${esc(songSite(t))}" target="_blank" rel="noopener" title="Opens in a new tab"${rowLinkTab()}` : sourceItemOf(t) ? `role="button"${rowLinkTab() || ' tabindex="0"'}` : `href="${esc(pathFor('item', { kind: 'song', id: t.id }))}"${rowLinkTab()}`}>${esc(songTitle(t))}</a>` : `<span class="ntext">${esc(songTitle(t))}</span>`}</div>${songSub(t, k, opts)}${opts.under ? opts.under(t, k) : ''}</div><span class="muted small">${t.duration_ms ? fmt(t.duration_ms) : ''}</span>${opts.extra ? opts.extra(t, k) : ''}${songHeart(t, k)}<button aria-haspopup="menu" aria-expanded="false" class="icon-btn" data-smore="${k}" title="More" aria-label="${esc(rowWords.more(t.title))}">${icon('more')}</button></div>`).join('')}</div>`; };
  // The list being selected from (while the bar is up): its page, its part of the page, each song's
  // key and the ticks. The same list drawn again where it stands (a playlist's sources answering, a
  // pin, the next search source, See all songs) takes Select over with the same songs ticked;
  // another page ends it
  let selNow = null;
  let selSession = 0;
  const selOn = () => (selBar && selNow) || null;
  const selPage = () => pathFor(state.view, state.viewArg) || state.view;
  const selWhere = (section) => section.id || (section.dataset.skind ? `skind:${section.dataset.skind}` : '');
  // (after a redraw: a selection whose list went and that no new list took over ends)
  const dropStaleSelect = () => { if (selOn() && !selNow.section.isConnected) endSelect(); };
  // The bar's Remove running (one DELETE per song): its list, and that list drawn again meanwhile,
  // take no presses (a row's own Remove or Move, a second Remove) until it is done, so no index
  // goes stale under it
  let selRemoving = null;
  // Another action running from the bar (Play, Add to queue, Add to collection…, Tag…): carried
  // over to a bar drawn anew by a library change or filter while it is under way, so its button
  // stays busy and cannot send the same action twice
  const selBusy = new Map(); // (by action: Add to queue still running while Tag… is pressed too)
  // A playlist change that goes by a song's place (a row's Remove, Move up or down, a pin, the
  // bar's Remove) holds that playlist's songs from the press until a draw that read the list after
  // the change has drawn them: a second press on the list still on screen would go by an old place
  // and change another song. One that doesn't answer in 30 s is cut, and its hold stays until the next library
  // change (the node may still make it) or 30 s more; a hold still on 30 s after its change
  // answered is read again. A read under a hold that doesn't answer in 15 s shows "Couldn't load
  // this playlist" with Try again, so the list is never left inert. (one hold per playlist;
  // plDraws: each playlist draw's number)
  const plHolds = new Map(); let plDraws = 0; const PL_HOLD_MS = 30000;
  let plShown = null; // (the playlist whose rows were drawn last, its songs' uris in their order)
  const plHeld = (id) => plHolds.has(id);
  const plHoldShow = () => { $$('#plsongs, #pllocal').forEach((x) => { x.inert = true; }); if (selBar) $$('button', selBar).forEach((b) => { b.disabled = true; }); };
  const clearPlHold = (id) => { const h = plHolds.get(id); plHolds.delete(id); if (h && h.resolve) h.resolve(); };
  const waitPlHold = (id, ms = 2000) => {
    const h = plHolds.get(id);
    if (!h || !h.done) return Promise.resolve();
    return Promise.race([h.done, new Promise((r) => setTimeout(r, ms))]);
  };
  // (the control that had focus in the list: the list going inert takes the focus away, the new
  // list gives it back. In a song's row, to that song's row wherever the new list has it (its uri,
  // or a local song's id, and which copy of it: a hold means the node may have another song at
  // that place now, and a second Enter there would change that song), the same kind of control;
  // the song gone, on to the next song still there, its ⋯ (plFocusIn). Elsewhere in the list, by its data attributes and its place
  // among its likes)
  const plKeysOf = (box) => (plShown && (box === 'pllocal' ? plShown.local : plShown.uris)) || [];
  // (`was`: the list the song was in, so when it is gone the focus goes on to the next song of that
  // list still there, plFocusIn)
  const plSongFocus = (box, keys, k, kind, alt) => (k >= 0 && k < keys.length ? { box, song: keys[k], copy: keys.slice(0, k).filter((u) => u === keys[k]).length, kind, alt, was: keys } : null);
  // (the place of a song's `copy`-th copy in `keys`, -1 when there is none)
  const plPlaceOf = (keys, song, copy) => { for (let k = 0, c = 0; k < keys.length; k++) if (keys[k] === song && c++ === copy) return k; return -1; };
  // (a song's × from the keyboard: the focus goes on to the song after it, else the one before.
  // `hid`: the places a source chip hides; it skips those (the next song that shows, else the shown
  // one before). When none shows any more the chip goes off, and it's the next song again.
  // `on`: handed on to a song the focus wasn't on: only the read that ends that press's own hold
  // gives it this kind, plSettle)
  const plNextFocus = (box, keys, k, kind, alt, hid) => {
    const rest = keys.map((_, i) => i).filter((i) => i !== k); const shows = (i) => !hid || !hid.has(i);
    let j = rest.findIndex((i) => i > k && shows(i)); if (j < 0) j = rest.findLastIndex((i) => i < k && shows(i)); if (j < 0) j = k < rest.length ? k : k - 1;
    const f = plSongFocus(box, rest.map((i) => keys[i]), j, kind, alt); if (f) f.on = true; return f;
  };
  // (a song's ⋯, or a link card's: where the focus lands on a song it wasn't on, plFocusIn)
  const PL_MORE = 'button[data-smore], button[data-cmore]';
  // (a focus handed on by a press, given back other than by the read that ends that press's own hold
  // (a read again, Try again, the hold's 30 s running out): that song's ⋯ too)
  const plSettle = (f) => (f && f.on ? { ...f, kind: PL_MORE, alt: undefined, on: false } : f);
  const plFocusOf = (a) => {
    const box = a && a.closest ? a.closest('#plsongs, #pllocal') : null; if (!box) return null;
    const row = a.closest('[data-srow]');
    if (row && box.contains(row)) { const f = plSongFocus(box.id, plKeysOf(box.id), Number(row.dataset.srow), a.tagName.toLowerCase() + [...a.attributes].filter((x) => x.name.startsWith('data-')).map((x) => (x.value === row.dataset.srow ? `[${x.name}]` : `[${x.name}="${CSS.escape(x.value)}"]`)).join(''), a.dataset.pup != null ? 'button[data-pdown]' : a.dataset.pdown != null ? 'button[data-pup]' : undefined); if (f) return f; } // (Move up at the top: Move down)
    const sel = a.tagName.toLowerCase() + [...a.attributes].filter((x) => x.name.startsWith('data-')).map((x) => `[${x.name}="${CSS.escape(x.value)}"]`).join('');
    return { box: box.id, sel, i: $$(sel, box).indexOf(a) };
  };
  // (a hold still on: the next draw of its playlist ends it)
  const plHoldEnd = (hold) => { if (plHolds.get(hold.id) !== hold) return; hold.cut = false; hold.focus = plSettle(hold.focus); hold.after = Math.min(hold.after, plDraws + 1); if (state.view === 'playlist' && state.viewArg === hold.id) render(); };
  // Runs `run(signal)` (the change) under the hold, then draws the playlist again; false when it
  // failed or another change of this playlist still holds it. `focus`: where the focus goes in the
  // list that ends the hold once the change is made (Move: the moved song's button), else (and when
  // it failed) back where it was
  const plWrite = async (id, run, focus, tf) => {
    if (plHeld(id)) { if (tf) tf.stop(); return false; }
    // (`from`: the song pressed, whose row decides whether the song the focus goes on to is scrolled into sight)
    let resolveHold = null;
    const done = new Promise((r) => { resolveHold = r; });
    const selBox = tf && tf.where === 'pllocal' ? 'pllocal' : 'plsongs';
    const hold = { id, after: Infinity, focus: plFocusOf(document.activeElement) || (tf && tf.ok() ? { box: selBox, sel: '[data-selstart]', i: 0, alt: PL_MORE, after: true, tf } : null), done, resolve: resolveHold }; hold.from = hold.focus; plHolds.set(id, hold); plHoldShow();
    const cut = new AbortController(); const limit = setTimeout(() => { cut.signal.why = new Error(`${phoneMode() ? 'This phone' : 'The node'} didn’t answer in time; the collection updates once it does`); cut.abort(); }, PL_HOLD_MS);
    let ok = false;
    try { await run(cut.signal); ok = true; if (focus) hold.focus = focus; } catch (e) { toast(e.message, 'error'); } finally { clearTimeout(limit); }
    if (plHolds.get(id) === hold) { if (cut.signal.aborted) hold.cut = true; else hold.after = plDraws + 1; setTimeout(() => plHoldEnd(hold), PL_HOLD_MS); }
    render();
    return ok;
  };

  // Multi-select (UX review, next tier): "Select" on a song list turns on checkboxes and a bar
  // with what to do to all of them; Escape or Cancel ends it. `opts.remove(indices)` on playlists.
  let selBar = null;
  // While selecting, the page ends the bar's height lower (--selbar), so the last songs scroll out
  // from under it and can be ticked too, and a song reached by Tab stops above the bar (app.css).
  // (a phone's connection bar goes above it while it shows: placeConnbar, once the selection's
  // scroll padding is gone too: the page's foot's room for a YouTube panel counts it)
  // (on a phone the bar sits 8 px above the actual mini player and tabs instead of a fixed height,
  // so a larger Android font size or taller mini player never lets it cover the mini player's title;
  // on a very short screen no higher than leaves its own top, All and Stop selecting, on the screen)
  const placeSelbar = () => {
    if (!selBar) return;
    const root = document.documentElement;
    if (root.dataset.shell !== 'phone') { root.style.removeProperty('--selbar-bottom'); return; }
    const bars = bottomBars();
    const top = bars.length ? Math.min(window.innerHeight, ...bars.map((el) => el.getBoundingClientRect().top)) : window.innerHeight;
    const want = Math.max(window.innerHeight - top + 8, kbHeight() + 8, 16);
    // (if the connection bar shows at the top because it didn't fit below the top bar, keep the
    // selection bar below its resting box so All and Stop selecting stay uncovered)
    const cb = document.getElementById('connbar');
    const ceiling = cb && !cb.hidden && !cb.classList.contains('low') && connbarSeen(cb) ? cb.offsetTop + cb.offsetHeight + 8 : 8;
    root.style.setProperty('--selbar-bottom', `${Math.max(ceiling > 8 ? 8 : 16, Math.min(want, window.innerHeight - selBar.offsetHeight - ceiling))}px`);
  };
  onConnbarPlace = placeSelbar;
  const selFind = (where) => (where ? $(where.startsWith('skind:') ? `[data-skind="${CSS.escape(where.slice(6))}"]` : `#${CSS.escape(where)}`, main) : null);
  const focusSelReturn = (sec, where, page) => {
    if (signedOut() || accountForgotten) return;
    const live = sec && sec.isConnected ? sec : (selPage() === page ? selFind(where) : null);
    if (live && live.closest('[inert]')) return;
    const can = (el) => !!el && el.getClientRects().length > 0 && !el.closest('[hidden], [inert]') && getComputedStyle(el).visibility !== 'hidden';
    if (live && !live.closest('[hidden]')) {
      const to = ['[data-selstart]', '[data-smore], [data-cmore], [data-act="more"]', '[data-splay], [data-act="play"]']
        .map((q) => $$(q, live).find(can))
        .find(Boolean);
      if (to) { to.focus({ preventScroll: true }); return; }
      const h = $('.section-head h3', live);
      if (can(h)) { focusPage(h); return; }
    }
    const ph = pageHeading();
    if (can(ph)) focusPage(ph);
  };
  const endSelect = (keepBusy = false, restore = false) => {
    if (!keepBusy) { selBusy.clear(); selSession += 1; }
    const was = selNow; const had = !!selBar;
    if (selBar) { selBar.ro.disconnect(); if (selBar.raf) cancelAnimationFrame(selBar.raf); window.removeEventListener('resize', selBar.onResize); if (window.visualViewport) { window.visualViewport.removeEventListener('resize', selBar.onResize); window.visualViewport.removeEventListener('scroll', selBar.onResize); } selBar.remove(); selBar = null; document.documentElement.style.removeProperty('--selbar'); document.documentElement.style.removeProperty('--selbar-bottom'); }
    $$('.selecting').forEach((b) => b.classList.remove('selecting')); $$('.selbox').forEach((c) => c.remove()); $$('[data-selstart]').forEach((b) => { b.setAttribute('aria-pressed', 'false'); });
    if (!keepBusy && was && was.section && was.section.isConnected
      && ($('.list-row.filtered[data-srow], .track.filtered[data-i]', was.section) || $('#filter', main)?.value.trim())) {
      was.section.dispatchEvent(new Event('sel-filter'));
    }
    if (had) placeConnbar();
    if (!keepBusy && was && was.section && was.section.isConnected && document.activeElement
      && was.section.contains(document.activeElement) && document.activeElement.matches('[data-selstart].selone')) {
      document.activeElement.blur();
      if (!restore) restore = true;
    }
    if (restore && !signedOut() && !accountForgotten && lostFocus()) {
      if (typeof restore === 'function') restore();
      else if (was) focusSelReturn(was.section, was.where, was.page);
    }
  };
  const enableSelect = (section, songs, opts = {}) => {
    if (!section || !songs.length) return;
    const head = $('.section-head', section); if (!head || $('[data-selstart]', head)) return;
    // (a list of one row has no Select: its bar would only offer what the row's ⋯ has, and a long
    // press there opens the ⋯. The button keeps its place unseen (selone, app.css), so the rows
    // don't move when a second song comes or goes, and shows for a selection a redraw carries
    // over, as when a song is taken out while selecting; it stays shown once it has been. One row
    // on screen: a collection's source filter leaving one row shows no Select either)
    // (the songs on screen: not the rows the playlist's or bookmarks' filter hides)
    const shown = () => { const hid = new Set($$('.list-row.filtered[data-srow], .track.filtered[data-i]', section).map((r) => Number(r.dataset.srow ?? r.dataset.i))); return songs.map((_, k) => k).filter((k) => !hid.has(k)); };
    head.insertAdjacentHTML('beforeend', `<button class="btn ghost sm selstart${shown().length < 2 ? ' selone' : ''}" data-selstart aria-pressed="false">${icon('check')}<span>Select</span></button>`);
    const sel = new Set();
    const draw = (refocusBar = null) => {
      if (!selBar) { selBar = document.createElement('div'); selBar.className = 'selbar'; selBar.setAttribute('role', 'toolbar'); selBar.setAttribute('aria-label', 'Selection'); selBar.onkeydown = (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target.closest('[data-sel="all"]')) e.preventDefault(); }; document.body.appendChild(selBar); placeSelbar(); const bar = selBar; bar.raf = 0; bar.ro = new ResizeObserver(() => { if (!bar.raf) bar.raf = requestAnimationFrame(() => { bar.raf = 0; if (bar.isConnected) { document.documentElement.style.setProperty('--selbar', `${bar.offsetHeight}px`); placeSelbar(); placeConnbar(); } }); }); bar.ro.observe(bar); ['.player', '#bottomnav', '#connbar'].forEach((q) => { const el = $(q); if (el) bar.ro.observe(el); }); bar.onResize = () => { placeSelbar(); placeConnbar(); }; window.addEventListener('resize', bar.onResize); if (window.visualViewport) { window.visualViewport.addEventListener('resize', bar.onResize); window.visualViewport.addEventListener('scroll', bar.onResize); } }
      const pickedIdx = [...sel].sort((a, b) => a - b);
      const picked = pickedIdx.map((k) => songs[k]);
      // (the actions in a group of their own: on a phone they make the bar's second row, under the count,
      // All and Stop selecting, each an icon over a short word, as the tabs; the button's name stays
      // the whole label)
      const act = (what, cls, ic, label, short) => `<button class="btn sm${cls}" data-sel="${what}" ${short ? `aria-label="${label}"` : ''} ${sel.size ? '' : 'disabled'}>${icon(ic)}${short ? `<span class="sel-long">${label}</span><span class="sel-short">${short}</span>` : `<span>${label}</span>`}</button>`;
      const visCount = shown().length;
      const refocus = refocusBar || (selBar.contains(document.activeElement) ? document.activeElement.dataset.sel : null);
      const selNoun = rowsNoun(picked);
      const canCol = (can('collections') || can('owner_music')) && offers('collections');
      selBar.innerHTML = `<span class="selcount">${countOf(sel.size, selNoun)} selected</span><span class="selacts">${act('play', ' primary', 'play', 'Play')}${act('queue', '', 'plus', 'Add to queue', 'Queue')}${canCol ? act('playlist', '', 'playlist', 'Add to collection…', 'Collection') : ''}${canTag() ? act('tag', '', 'tag', 'Tag…', 'Tag') : ''}${aiReady() && canTag() ? act('tag-ai', '', 'ai', 'Tag these', 'Tag these') : ''}${opts.remove ? act('remove', ' danger', 'trash', 'Remove') : ''}</span><button class="btn sm ghost" data-sel="all" ${visCount ? '' : 'disabled'}>${visCount && sel.size === visCount ? 'None' : 'All'}</button><button class="icon-btn" data-sel="cancel" aria-label="Stop selecting">${icon('close')}</button>`;
      const trackSelFocus = () => {
        const had = !!selBar && selBar.contains(document.activeElement);
        const gen = navGen; let acted = false; const ctl = new AbortController();
        if (had) {
          if (navCtl) navCtl.signal.addEventListener('abort', () => ctl.abort(), { once: true });
          const mark = (ev) => { if (ev.repeat) return; if (!ev.target.closest || !ev.target.closest('dialog, .selbar')) acted = true; };
          for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, mark, { capture: true, passive: true, signal: ctl.signal });
        }
        return { where: selNow && selNow.where, ok: () => had && !acted && gen === navGen, stop: () => ctl.abort() };
      };
      const runSel = (what, ev, fn, closeOnDone = true) => {
        const tf = trackSelFocus();
        const job = { id: selNow.id, page: selNow.page, where: selNow.where, what, ev, tf, p: null, ref: null };
        const raw = (async () => {
          // (a Spotify Connect play: until Spotify took it, outside the zone's turn)
          try { const out = await fn(job); if (job.ref && job.ref.connect) await job.ref.connect; return out; }
          finally {
            tf.stop();
            const still = selBusy.get(what) === job;
            if (still) selBusy.delete(what);
            if (selOn() && selNow.id === job.id && selNow.page === job.page && selNow.where === job.where) {
              const refused = !!(job.ref && job.ref.zoneRefused);
              if (closeOnDone && still && !refused) endSelect(false, tf.ok());
              else if ((!closeOnDone || (refused && zonePop.hidden)) && lostFocus()) {
                const nb = $(`[data-sel="${what}"]`, selBar);
                if (nb && !nb.disabled) nb.focus({ preventScroll: true });
              }
            }
          }
        })();
        job.p = raw.catch(() => {});
        selBusy.set(what, job);
        return raw;
      };
      const closeSame = (job) => { if (selBusy.get(job.what) === job && selOn() && selNow.id === job.id && selNow.page === job.page && selNow.where === job.where) endSelect(false, !!(job.tf && job.tf.ok())); };
      $$('[data-sel]', selBar).forEach((b) => b.onclick = async (e) => {
        const what = b.dataset.sel;
        if (what === 'cancel') return endSelect(false, true);
        if (what === 'all') { if (sel.size === shown().length) sel.clear(); else shown().forEach((k) => sel.add(k)); $$('.selbox input', section).forEach((c) => { c.checked = sel.has(Number(c.dataset.k)); }); return draw(); }
        // Picked cards (web pages, posts) don't play: the songs (and library albums, when opts.play expands them) do
        const canPlayPicked = (t) => !t.card || (!!opts.play && t.kind === 'album' && t.albumId != null);
        const songsPicked = picked.filter((t) => !t.card);
        if ((what === 'play' || what === 'queue') && !(opts.play ? picked.some(canPlayPicked) : songsPicked.length)) { toast('Nothing to play: links and posts open, they don’t play'); return; }
        const toTag = canBeTagged(picked);
        if (what === 'play') return runSel('play', e, (job) => {
          job.ref = { zoneRefused: false };
          const playOpts = { ref: job.ref, gen: navGen, selId: job.id, fromSelect: true, onTaken: () => { if (selOn() && selNow.id === job.id && selNow.page === job.page && selNow.where === job.where) endSelect(false, !!(job.tf && job.tf.ok())); } };
          return opts.play ? opts.play(pickedIdx, 'replace', b, { ...playOpts, ev: e }) : playSongs(songsPicked, 0, 'replace', opts.plays_from, b, opts.fallback, playOpts);
        });
        if (what === 'queue') return runSel('queue', e, (job) => {
          job.ref = { zoneRefused: false };
          const playOpts = { ref: job.ref, gen: navGen, selId: job.id, fromSelect: true };
          return opts.play ? opts.play(pickedIdx, 'end', b, { ...playOpts, ev: e }) : playSongs(songsPicked, 0, 'end', opts.plays_from, b, opts.fallback, playOpts);
        });
        if (what === 'playlist') {
          if (!canCol) return;
          return runSel('playlist', e, async (job) => {
            if (!collectionItems(picked).added) { const n = rowsNoun(picked); toast(`Nothing here can be added to a collection: ${picked.length === 1 ? `this ${n.slice(0, -1)} has` : `these ${n} have`} no address yet`); return; }
            const gen = navGen;
            // (whether collections go to a homeserver too, asked alongside: the toast's stayNote says so only then)
            await Promise.all([readPlaylists(), pubkyUser()]);
            if (gen !== navGen || !selOn() || selNow.page !== job.page || selNow.where !== job.where || signedOut() || accountForgotten) return;
            const col = collectionItems(picked);
            const colCheck = colCheckFor(col, picked.length === 1 ? picked[0] : null);
            const add = async (pl) => { try { await addCollectionItems(pl, col, true); closeSame(job); } catch (er) { toast(er.message, 'error'); } };
            return playlistPicker(add, 'New collection', async (name) => { try { await createCollectionWith(name, col); closeSame(job); } catch (er) { toast(er.message, 'error'); } }, colCheck ? { check: colCheck } : {});
          }, false);
        }
        if (what === 'tag' || what === 'tag-ai') {
          if (!toTag.length) { toast('Nothing to tag: links and posts can’t be tagged'); return; }
          const finishSelTag = async (job, onDone) => {
            if (selBusy.get(job.what) === job) closeSame(job);
            else if (selOn() && selNow.id === job.id && selNow.page === job.page && selNow.where === job.where) endSelect(false, !!(job.tf && job.tf.ok()));
            const p = onDone(true);
            if (!p) return;
            await p;
            if (!job.tf || !job.tf.ok() || signedOut() || accountForgotten) return;
            // If keepPlace unhid a .selone Select button across an in-place redraw (e.g. a smart
            // collection shrinking to 1 song), restore .selone and hand focus to the remaining row.
            const sec = lostFocus() ? null : selFind(job.where);
            const oneBtn = sec && document.activeElement && sec.contains(document.activeElement)
              && document.activeElement.matches('[data-selstart]')
              && $$('.srow:not(.filtered), .track:not(.filtered)', sec).length < 2 ? document.activeElement : null;
            if (oneBtn) oneBtn.classList.add('selone');
            if (oneBtn || lostFocus()) focusSelReturn(sec, job.where, job.page);
          };
          if (what === 'tag-ai') {
            return runSel('tag-ai', e, async (job) => {
              const view0 = state.view; const gen0 = navGen;
              const onDone = redrawAfterTag(view0, gen0);
              const didTag = await openTagProposalsDialog(toTag, {
                scope: 'selection',
                title: countOf(toTag.length, rowsNoun(toTag)),
                onUndo: () => {
                  if (gen0 === navGen && state.view === view0 && ['item', 'playlist', 'smart', 'tags', 'tag', 'genres'].includes(state.view)) return render();
                },
              });
              if (didTag) await finishSelTag(job, onDone);
            }, false);
          }
          return runSel('tag', e, async (job) => {
            const onDone = redrawAfterTag();
            let pending = null;
            let doneP = null;
            const finishOnce = () => (doneP || (doneP = finishSelTag(job, onDone)));
            const didTag = await openTagDialog(toTag, countOf(toTag.length, rowsNoun(toTag)), {
              onPending: (p) => { pending = p; },
              onDone: (ch) => { if (ch) finishOnce(); },
            });
            if (pending) await pending;
            if (didTag || doneP) await finishOnce();
          }, false);
        }
        // (while the songs go, one by one, the bar waits and a redraw meanwhile ends Select rather
        // than handing its ticks to the half-changed list)
        // (a failure part way ends Select: the ticks no longer point at the same songs; the list is
        // drawn again by opts.remove)
        if (what === 'remove') { if (selRemoving && selRemoving.page === selNow.page && selRemoving.where === selNow.where) return; const tf = trackSelFocus(); const job = { page: selNow.page, where: selNow.where, sel, held: [section] }; selRemoving = job; section.inert = true; draw(); try { await opts.remove([...sel].sort((a, b) => b - a), tf, selNoun); } catch (er) { toast(er.message, 'error'); } finally { if (selRemoving === job) selRemoving = null; const held = !!(opts.held && opts.held()); if (!held) { tf.stop(); job.held.forEach((x) => { x.inert = false; }); } const after = !held && tf.ok() ? (opts.afterRemove || true) : false; if (selOn() && selNow.sel === sel) endSelect(false, after); else if (after && !signedOut() && !accountForgotten && lostFocus()) { if (typeof after === 'function') after(); else focusSelReturn(null, job.where, job.page); } } }
      });
      if ((selRemoving && selRemoving.sel === sel) || (opts.held && opts.held())) $$('button', selBar).forEach((b) => { b.disabled = true; });
      for (const job of selBusy.values()) {
        if (!selNow || job.page !== selNow.page || job.where !== selNow.where) continue;
        const nb = $(`[data-sel="${job.what}"]`, selBar);
        if (nb && !nb.disabled && !BUSY.has(nb)) busy(nb, () => job.p, job.ev);
      }
      if (refocus) { const b = $(`[data-sel="${CSS.escape(refocus)}"]`, selBar); if (b && !b.disabled) b.focus({ preventScroll: true }); }
    };
    // (a song's key: opts.keys, else its library id, page or address, so the same list drawn again
    // with its sources found still has the same keys)
    const keyOf = (t, k) => (opts.keys && opts.keys[k]) ?? t.track_id ?? t.page ?? t.uri ?? t.id ?? t.title;
    const keys = songs.map(keyOf);
    let lastVis = new Set(shown());
    const addBox = (row, ticks) => {
      const k = Number(row.dataset.srow ?? row.dataset.i);
      row.insertAdjacentHTML('afterbegin', `<label class="selbox" title="Select"><input type="checkbox" data-k="${k}" aria-label="Select ${esc(songs[k] ? songs[k].title : '')}"></label>`);
      const c = $('.selbox input', row);
      if (ticks && ticks.has(k) && !row.classList.contains('filtered')) { c.checked = true; sel.add(k); }
      c.onclick = (ev) => ev.stopPropagation(); c.onchange = () => { if (c.checked) sel.add(k); else sel.delete(k); draw(); };
    };
    // Select starts with nothing ticked (or with the ticks a redraw carries over)
    const start = (btn, ticks, refocusBar = null, keepBusy = false) => {
      endSelect(keepBusy); sel.clear(); lastVis = new Set(shown()); section.classList.add('selecting'); btn.classList.remove('selone'); btn.setAttribute('aria-pressed', 'true');
      selNow = { id: selSession, section, page: selPage(), where: selWhere(section), keys, sel };
      // (a carried tick on a row the filter hides is dropped: Remove would take it unseen)
      $$('.srow[data-srow], .track[data-i]', section).forEach((row) => addBox(row, ticks));
      draw(refocusBar);
    };
    // A list that grows as it scrolls, or whose rows a filter's matches replace (Songs), says so
    // after it put rows in, with `songs` kept up to date: its new rows get their boxes while
    // selecting, and each tick stays with its song, found by its key; a ticked song the
    // filter's matches leave out is dropped, as a filter that hides rows does (sel-filter)
    section.addEventListener('sel-rows', () => {
      const ticked = new Set([...sel].map((k) => keys[k]));
      keys.length = 0; songs.forEach((t, k) => { keys.push(keyOf(t, k)); });
      lastVis = new Set(shown());
      const b = $('[data-selstart]', head); if (!b) return;
      if (!section.classList.contains('selecting')) { b.classList.toggle('selone', lastVis.size < 2); return; }
      sel.clear(); const ticks = new Set(); keys.forEach((x, k) => { if (ticked.has(x)) ticks.add(k); });
      $$('.srow[data-srow], .track[data-i]', section).forEach((row) => {
        const c = $('.selbox input', row);
        if (!c) { addBox(row, ticks); return; }
        const k = Number(c.dataset.k); c.checked = ticks.has(k) && !row.classList.contains('filtered'); if (c.checked) sel.add(k);
      });
      draw();
    });
    section.addEventListener('sel-filter', () => {
      const b = $('[data-selstart]', head); if (!b) return;
      const vis = new Set(shown());
      const same = vis.size === lastVis.size && [...vis].every((k) => lastVis.has(k));
      lastVis = vis;
      if (!section.classList.contains('selecting')) { b.classList.toggle('selone', vis.size < 2); return; }
      if (same) return;
      for (const k of [...sel]) if (!vis.has(k)) sel.delete(k);
      $$('.selbox input', section).forEach((c) => { c.checked = sel.has(Number(c.dataset.k)); });
      draw();
    });
    $('[data-selstart]', head).onclick = (e) => { if (section.classList.contains('selecting')) return endSelect(); start(e.currentTarget, null); };
    // This list in place of the one being selected from: Select goes on here with the ticked songs
    // that are still in it, found by their key and by which copy of it they were (the 2nd copy of
    // a song ticked is the 2nd copy now). A song whose copies came or went has its tick dropped,
    // as which copy was ticked isn't sure; the bar counts what's left
    const was = selOn();
    const removing = selRemoving && selRemoving.page === selPage() && selRemoving.where === selWhere(section);
    if (removing) { section.inert = true; selRemoving.held.push(section); } else if (was && !was.section.isConnected && was.page === selPage() && was.where === selWhere(section)) {
      const refocusBar = selBar && selBar.contains(document.activeElement) ? document.activeElement.dataset.sel : null;
      const copies = (list) => { const m = new Map(); list.forEach((x, j) => { if (!m.has(x)) m.set(x, []); m.get(x).push(j); }); return m; };
      const then = copies(was.keys); const now = copies(keys); const ticks = new Set();
      was.sel.forEach((k) => { const x = was.keys[k]; const a = then.get(x); const b = now.get(x); if (b && b.length === a.length) ticks.add(b[a.indexOf(k)]); });
      start($('[data-selstart]', head), ticks, refocusBar, true);
    }
  };
  let escOverLayer = false;
  document.addEventListener('keydown', (e) => {
    if (escKey(e)) escOverLayer = !$('#nowplaying').hidden || !!document.querySelector('dialog[open], .fb-menu, .popover.menu:not([hidden]), #qpanel:not([hidden]), #zonepop:not([hidden]), #volpop:not([hidden]), #jobpop:not([hidden])');
  }, true);
  document.addEventListener('keydown', (e) => { const over = escOverLayer; escOverLayer = false; if (escKey(e) && selBar && !over && !e.defaultPrevented) { const fromSel = selBar.contains(document.activeElement) || (!!selNow && !!selNow.section && !!document.activeElement && !!document.activeElement.closest('.selbox') && selNow.section.contains(document.activeElement)); endSelect(false, fromSel || lostFocus()); } });
  // Only one sticky bar exists on #main at a time; a redraw replaces its listener cleanly.
  let stickyOff = null;
  // A compact header once the page's big one scrolls away: the title and Play stay at hand
  const stickyHead = (title, onPlay) => {
    if (stickyOff) stickyOff();
    const hero = $('.hero', main); if (!hero || !window.IntersectionObserver) return;
    main.insertAdjacentHTML('afterbegin', `<div class="stickyhead" hidden><strong>${esc(title)}</strong><button class="btn sm primary" data-sticky-play>${icon('play')} Play</button></div>`);
    const bar = $('.stickyhead', main);
    $('[data-sticky-play]', bar).onclick = (e) => onPlay(e.currentTarget);
    // Read the latest observation in a batch and require #main to actually have scrolled past
    // .hero, so an early or batched IntersectionObserver false entry never traps .stickyhead over Back.
    const sync = (en) => {
      const m = main.getBoundingClientRect();
      const hidden = !m.height || !hero.getClientRects().length || main.scrollTop <= 0
        || hero.getBoundingClientRect().bottom > m.top + 1 || !!(en && en.isIntersecting);
      if (bar.hidden !== hidden) { bar.hidden = hidden; placeConnbar(); }
    };
    const io = new IntersectionObserver((entries) => {
      if (!document.body.contains(bar)) { off(); return; }
      sync(entries[entries.length - 1]);
    }, { root: main, threshold: 0 });
    const onScroll = () => {
      if (!document.body.contains(bar)) { off(); return; }
      if (!bar.hidden || main.scrollTop > 0) sync(null);
    };
    const off = () => { io.disconnect(); main.removeEventListener('scroll', onScroll); if (stickyOff === off) stickyOff = null; };
    stickyOff = off;
    main.addEventListener('scroll', onScroll, { passive: true });
    io.observe(hero);
  };
  // (the click before this one: clickWas, by rowSpot, above bindTrackRows)
  const bindSongRows = (box, all, ctx = {}) => {
    $$('[data-srow]', box).forEach((r) => { const t = all[Number(r.dataset.srow)]; if (!t) return; if (t.id != null) r.dataset.sid = t.id; if (t.track_id != null) r.dataset.tid = t.track_id; else if (t.uri || t.page || t.id) r.dataset.suri = t.uri || t.page || t.id; });
    markDownloads(box);
    // Cards (web pages, posts) and unmatched lines don't play: play the songs only, from the one
    // clicked; a click on one that doesn't play does nothing
    const songs = all.filter((t) => !t.card); const at = (k) => Math.max(0, songs.indexOf(all[k]));
    const goPlay = ctx.play || playSongs;
    $$('[data-splay]', box).forEach((b) => b.onclick = (e) => { e.stopPropagation(); goPlay(songs, at(Number(b.dataset.splay)), 'replace', ctx.plays_from, b, ctx.fallback, { row: true }); });
    // While selecting, a tap on a row ticks it (on phones a long press starts selecting, and the
    // next taps add songs): it never plays and replaces the queue then. Its box ticks itself.
    // The second click of a double click doesn't start the song again and selects no word of the row,
    // and a drag that selects the row's text doesn't start it, as on a library song row. Only a selection
    // with words in it that starts or ends in the row holds it (a mouse drag's click has both ends there):
    // on a touch screen the rows can't be selected, so a selection made elsewhere stays, even one across
    // the rows or an empty one inside a row, and a tap on the row plays.
    // A quick tap on the next row can come as a double tap's second (a phone counts taps up to 100 dp
    // apart, more than a row), so only a second click on the row the first one hit is held. The
    // mousedown guard stays on every row: a word selected on the next row would hold its click too
    $$('[data-srow]', box).forEach((r) => {
      const card = r.matches('[data-card], [data-search], [data-albumcard]');
      r.onmousedown = (e) => { if ((!card || r.closest('.selecting')) && e.detail > 1 && !e.target.closest('a, button, input, select, textarea, label')) e.preventDefault(); };
      r.onclick = (e) => {
        if (e.target.closest('a,button')) return;
        if (r.closest('.selecting')) { const c = $('.selbox input', r); if (c && !e.target.closest('.selbox')) { c.checked = !c.checked; c.dispatchEvent(new Event('change', { bubbles: true })); } return; }
        if (card) return;
        const again = e.detail > 1 && clickWas === srowSpot(r);
        const s = getSelection(); if (again || (String(s) !== '' && (r.contains(s.anchorNode) || r.contains(s.focusNode)))) return;
        state.startAnchor = null; // (a tap on the row, not a press of a Play: no spinner on one pressed before)
        goPlay(songs, at(Number(r.dataset.srow)), 'replace', ctx.plays_from, r, ctx.fallback, { row: true });
      };
    });
    fillCards(box);
    $$('[data-calbum]', box).forEach((a) => a.onclick = (e) => { e.stopPropagation(); if (opensElsewhere(e)) return; e.preventDefault(); setView('item', { kind: 'album', id: 'lib-' + a.dataset.calbum }); });
    // A card's ⋯: the row's own moves (on phones the only way to them), open it, copy its link
    $$('[data-cmore]', box).forEach((b) => b.onclick = (e) => {
      e.stopPropagation(); const k = Number(b.dataset.cmore); const t = all[k]; const web = webUrl(t.page);
      const row = b.closest('.srow'); const title = (row && $('.name', row)?.textContent) || t.title;
      const isLibAlb = t.kind === 'album' && t.albumId != null;
      showMenu(b, [{ title },
        ...(ctx.rowExtra ? ctx.rowExtra(k, b.closest('.srow')) : []),
        ...(isLibAlb ? [{ label: 'Go to album', icon: 'disc', run: () => setView('item', { kind: 'album', id: 'lib-' + t.albumId }) }] : web ? [{ label: 'Open', icon: 'external', run: () => window.open(web, '_blank', 'noopener') }] : []),
        ...(isLibAlb && canTag() && t.canTag ? [{ label: 'Tag…', icon: 'tag', own: true, run: () => openTagDialog({ uri: t.page }, t.title) }] : []),
        { label: 'Copy link', icon: 'copy', run: () => copyWithToast(t.page) }]);
    });
    // A song's copies: the default first; picking one plays that copy from this row on (the default stays)
    $$('[data-sver]', box).forEach((b) => b.onclick = (e) => {
      e.stopPropagation(); const k = Number(b.dataset.sver); const t = all[k];
      const vs = [...t.versions].sort((x, y) => Number(y.best) - Number(x.best));
      // Every listener may play any copy: { all } keeps the homeserver's copies in the list for them too
      showMenu(b, [{ title: `${t.title}: versions` }, ...vs.map((v) => ({ label: versionLabel(v) + (v.best ? ' · plays by default' : ''), icon: v.best ? 'check' : 'play',
        run: () => playSongs(songs.map((x) => (x === t ? { ...x, track_id: v.track_id, uri: null } : x)), at(k), 'replace', ctx.plays_from, b, ctx.fallback, { row: true }) }))], { all: true });
    });
    // The row's heart: saves and turns over in place, so a long list never redraws under you.
    // Its press goes through busy() like every other (the spinner, one save per press, and the
    // keyboard keeps the button — disabling it mid-press would drop focus to the top of the page).
    $$('[data-sfav]', box).forEach((b) => { heartSong.set(b, all[Number(b.dataset.sfav)]); b.onclick = async (e) => {
      e.stopPropagation(); e.preventDefault();
      const t = all[Number(b.dataset.sfav)]; if (!t) return;
      const refs = removeFavRefsOf(t);
      const addr = itemWebUri(t, 'song');
      const ref = t.track_id != null ? { track_id: t.track_id } : (addr ? { uri: addr } : refs[0]);
      if (!refs.length && (!ref || (ref.uri == null && ref.track_id == null))) { toast('This song has no address to save yet'); return; }
      const on = !b.classList.contains('on');
      const meta = favMeta({ title: t.title, artist: t.artist, image: t.image, kind: 'track', site: serviceOfUrl(addr || '') });
      try {
        if (on) {
          if (await setFavourite(ref, true, true, false, meta)) setHeart(b, true, t.title);
        } else {
          await removeFavourites(refs.length ? refs : [ref], true, false, meta);
          setHeart(b, songFav(t), t.title);
        }
      } catch (er) {
        toast((er && er.message) || 'Could not update Bookmarks', 'error');
      }
    }; });
    $$('[data-ssong]', box).forEach((a) => a.onclick = (e) => { e.stopPropagation(); if (opensElsewhere(e)) return; e.preventDefault(); const t = all[Number(a.dataset.ssong)]; if (songSite(t)) return openWebOrTell(songSite(t)); const si = sourceItemOf(t); if (si) return setView('source-item', si); setView('item', { kind: 'song', id: t.id }); });
    hydrateArtistCredits(box);
    $$('[data-salbum]', box).forEach((a) => a.onclick = (e) => { e.stopPropagation(); if (opensElsewhere(e)) return; e.preventDefault(); setView('item', { kind: 'album', id: all[Number(a.dataset.salbum)].album_id }); });
    const itemOpts = (b) => {
      const k = Number(b.dataset.smore); const t = all[k];
      return { title: t.title, songs: [t], identify: ctx.identify ? () => ctx.identify(k) : null, plays_from: ctx.plays_from, fallback: ctx.fallback, artistId: t.artist_id, artistName: t.artist, credits: artistCredits(t), albumId: t.album_id, openOn: t.page ? [{ source: serviceOfUrl(t.page) || (t.uri || '').split(':')[0], url: t.page, label: '' }] : [], path: t.id ? pathFor('item', { kind: 'song', id: t.id }) : null, extra: ctx.rowExtra ? ctx.rowExtra(k, b.closest('.srow')) : [], ...(ctx.playOne ? { playNone: (how, btn) => ctx.playOne(at(k), how, btn) } : {}) };
    };
    $$('[data-smore]', box).forEach((b) => { b._itemMenuOpts = () => itemOpts(b); b.onclick = (e) => { e.stopPropagation(); return trackPendingMenu(b, itemMenu(b, itemOpts(b))); }; });
  };
  // One tile for albums and artists: click opens the item page, the hover Play plays it.
  // Tiles while a grid loads: the same grid, square covers and the two text lines a tile has
  // (`cls`: more classes for the grid, as Search's .sk-grid)
  const tileSkeleton = (n, cls = '') => (n ? `<div class="grid${cls ? ' ' + cls : ''}" aria-hidden="true">${'<div class="tile sk-tile"><div class="art skeleton"></div><div class="t"><span class="skeleton sk-text">&nbsp;</span></div><div class="a"><span class="skeleton sk-text short">&nbsp;</span></div></div>'.repeat(n)}</div>` : '<p class="muted small"><span class="skeleton sk-text">&nbsp;</span></p>');
  // Song rows while a list loads: a song row's own parts (number, play, cover, two lines, length,
  // More), so each is as tall as the row that replaces it
  const rowSkeleton = (n) => (n ? `<div class="list" aria-hidden="true">${'<div class="list-row srow sk-srow"><span class="num muted small">&nbsp;</span><span class="icon-btn"></span><span class="thumbwrap"><span class="thumb skeleton"></span></span><div class="grow"><div class="name"><span class="skeleton sk-text">&nbsp;</span></div><div class="sub"><span class="skeleton sk-text short">&nbsp;</span></div></div><span class="muted small">&nbsp;</span><span class="icon-btn"></span></div>'.repeat(n)}</div>` : '');
  // How many tiles (or rows) a Home row had last time (`n` given: remember it)
  const homeCount = (k, n, first = 4) => {
    let all = {}; try { all = JSON.parse(localStorage.getItem('pm.homeCounts') || '{}') || {}; } catch { /* none kept */ }
    if (n == null) return Number.isInteger(all[k]) ? all[k] : first;
    if (all[k] !== n) { all[k] = n; try { localStorage.setItem('pm.homeCounts', JSON.stringify(all)); } catch { /* private window */ } }
    return n;
  };
  const itemTileGrid = (tiles, kind) => `<div class="grid">${tiles.map((a, k) => `<button class="tile" data-tile="${k}" title="${esc(a.title)}"><div class="art" style="background:linear-gradient(135deg, hsl(${hue(a.title)} 38% 30%), hsl(${(hue(a.title) + 40) % 360} 42% 18%))"><span>${esc(initials(a.title))}</span>${a.image ? `<img loading="lazy" alt="" src="${esc(imgSrc(a.image))}" data-err="remove">` : ''}${coverBadge(coverSvc(a), true)}<span class="tile-play" data-tileplay="${k}" role="button" title="Play">${icon('play')}</span></div><div class="t">${esc(a.title)}</div><div class="a">${esc(a.year || '')}</div>${coverFrom(coverSvc(a))}</button>`).join('')}</div>`;
  // The same albums as rows (a song's On the album, docs/ux/12-item-page.html): a small cover, the
  // title and year, Play; the row opens the album. As a Collections list row, and bound by
  // bindItemTiles like the tiles. The cover keeps the tile's source badge, and the row's name says
  // where it is from. On a phone one album was a tile half the screen wide.
  const itemRowList = (tiles) => `<div class="list compact">${tiles.map((a, k) => { const badge = coverBadge(coverSvc(a), true); const from = coverFrom(coverSvc(a)).replace(/<[^>]*>/g, ''); return `<div class="list-row clickable" data-tile="${k}" tabindex="0" role="link" title="${esc(a.title)}" aria-label="${esc(a.title)}${a.year ? `, ${esc(a.year)}` : ''}${from}">${mosaic([a.image], a.title, `pl-thumb${badge ? ' badged' : ''}`).replace(/<\/div>$/, `${badge}</div>`)}<div class="grow"><div class="name">${esc(a.title)}</div>${a.year ? `<div class="sub">${esc(a.year)}</div>` : ''}</div><button class="icon-btn" data-tileplay="${k}" title="Play" aria-label="Play ${esc(a.title)}">${icon('play')}</button></div>`; }).join('')}</div>`;
  // A service's artist in the app without a node, as playItemPage takes it (songs also without top songs)
  const phoneArtistOf = (kind, h) => { const page = kind === 'artist' && phoneMode() && h && uriOf('artist', String(h.id || '')); return page ? { kind, page, title: h.title } : null; };
  const sourceItemOf = (it) => (it && it.source_item && it.sources && it.sources.length === 1 && (!it.page || /^https:\/\/musicbrainz\.org\/release\//.test(it.page))) ? { source: it.sources[0], id: it.source_item } : null;
  const playSourceItemTarget = (it, target, anchorEl) => readAndPlay((it && it.title) || '', (signal) => api('GET', `/sources/${encodeURIComponent(target.source)}/items/${encodeURIComponent(target.id)}`, undefined, signal ? { signal } : {}), (pg, ask, turn, gen) => {
    const qs = (pg.tracks || []).filter((t) => t.url).map((t) => ({ uri: t.url, title: t.title, artist: t.artist || pg.creator || '', album: t.album || pg.title || '', duration_ms: t.duration_ms, image: t.image || pg.image || null }));
    return playSongs(qs, 0, 'replace', null, anchorEl, { artist: pg.creator, album: pg.title, image: pg.image }, { ask, gen, ...(turn ? { turn } : {}) });
  });
  const bindItemTiles = (box, tiles, kind) => {
    $$('[data-tile]', box).forEach((b) => b.onclick = (e) => { if (e.target.closest('[data-tileplay]')) return; const it = tiles[Number(b.dataset.tile)]; const si = sourceItemOf(it); if (si) return setView('source-item', si); setView('item', { kind, id: it.id }); });
    $$('[data-tileplay]', box).forEach((b) => b.onclick = (e) => { e.stopPropagation(); const tile = tiles[Number(b.dataset.tileplay)]; const si = sourceItemOf(tile); if (si) return playSourceItemTarget(tile, si, b); const artist = phoneArtistOf(kind, tile); if (artist) return playItemPage(artist, b); return readAndPlay((tile && tile.title) || '', (signal) => api('GET', `/item/${kind}/${encodeURIComponent(tile.id)}`, undefined, signal ? { signal } : {}), (pg, ask, turn, gen) => playSongs(pg.songs, 0, 'replace', pg.plays_from, b, { artist: pg.artist && pg.artist.name, album: pg.title, image: pg.image }, { ask, gen, ...(turn ? { turn } : {}) })); });
  };

  // An artist's releases (owner's report on /artist/tidal-4805908: one "Albums" grid of every
  // single and remix): Albums, then EPs & singles, then Other releases, by the type the service
  // gives each release (the node's `release_type`; never guessed from a title or a track count).
  // A compilation, or a release the service doesn't type, is Other. Each section is newest first
  // (the node's order), shows its first 12 and has View all: a paged grid with its own path.
  const REL_SECTIONS = [['mine', 'In your library', 'library'], ['albums', 'Albums', 'albums'], ['eps', 'EPs & singles', 'eps-singles'], ['other', 'Other releases', 'other']];
  const REL_PREVIEW = 12; const REL_PAGE = 48;
  const relKey = (a) => (a.compilation || !a.release_type ? 'other' : a.release_type === 'album' ? 'albums' : a.release_type === 'ep' || a.release_type === 'single' ? 'eps' : 'other');
  // (your library's come first, in a section of their own, on a page that also lists what the services
  // have beyond them: files say no type, so they would end up last)
  const relMine = (a) => /^lib-/.test(String(a.id || ''));
  const relGroups = (albums) => { const g = { mine: [], albums: [], eps: [], other: [] }; const both = (albums || []).some(relMine) && !(albums || []).every(relMine); for (const a of albums || []) g[both && relMine(a) ? 'mine' : relKey(a)].push(a); return g; };
  // With nothing typed (a library artist: files carry no release type) the one section is "Releases"
  const relTitle = (key, g) => (key === 'other' && !g.albums.length && !g.eps.length ? 'Releases' : (REL_SECTIONS.find(([k]) => k === key) || [, 'Releases'])[1]);
  // A tile says what the service says besides its section: EP or Single, Compilation, and MusicBrainz's other secondary types (Live, Remix…)
  const relTile = (a, key) => ({ ...a, year: [a.year, a.compilation ? 'Compilation' : key === 'eps' ? (a.release_type === 'ep' ? 'EP' : 'Single') : '', ...(a.secondary_types || []).filter((t) => t !== 'Compilation')].filter(Boolean).join(' · ') });
  // A list that isn't the whole catalogue (a page failed, or the fetch stopped at its bound) counts "at least"
  const relCount = (n, cat) => `${n}${cat && cat.complete === false && n ? '+' : ''}`;
  const relSvc = (pg) => { const id = (pg.catalogue && pg.catalogue.source) || (pg.plays_from && pg.plays_from.service) || ''; return SERVICE_NAMES[id] || (id === 'musicbrainz' ? 'MusicBrainz' : id) || 'the service'; };
  // What the list is, said plainly: still coming, failed, partial, cut at the bound; else nothing
  const relStatus = (pg, stuck) => {
    const cat = pg.catalogue; const n = (pg.albums || []).length; const svc = esc(relSvc(pg));
    const retry = '<button class="btn sm again" id="irelretry">Try again</button>';
    if (pg.pending && !n) return stuck ? `<p class="muted small relnote" id="irelstatus" role="status">${svc} is still listing this artist’s releases. ${retry}</p>` : `<p class="muted small relnote" id="irelstatus" role="status"><span class="spin"></span> Getting the releases from ${svc}…</p>`;
    if (!cat) return '';
    if (cat.error && !n) return `<div class="notice retry relnote" id="irelstatus" role="alert">${svc} didn’t list the releases: ${esc(cat.error)} ${retry}</div>`;
    if (cat.error) return `<p class="muted small relnote" id="irelstatus" role="status">Only ${n} releases arrived: ${svc} stopped answering (${esc(cat.error)}). ${retry}</p>`;
    if (cat.truncated) return `<p class="muted small relnote" id="irelstatus">${svc} lists more than ${n} releases for this artist; these are the first ${n} it lists, newest first.</p>`;
    if (cat.complete === false) return `<p class="muted small relnote" id="irelstatus">${svc} didn’t say whether this is the whole list: it may not be every release.</p>`;
    return '';
  };
  const relSections = (pg) => {
    const g = relGroups(pg.albums);
    return REL_SECTIONS.filter(([k]) => g[k].length).map(([k, , slug]) => `<section class="section relsec" data-rel="${k}" aria-labelledby="irel-${k}"><div class="section-head"><div class="relhead"><h3 id="irel-${k}">${esc(relTitle(k, g))}</h3><span class="muted small relcount">${relCount(g[k].length, pg.catalogue)}</span></div>${g[k].length > REL_PREVIEW ? `<button class="link relall" data-relall="${k}" data-slug="${slug}" aria-label="View all ${esc(relTitle(k, g))}">View all</button>` : ''}</div>${itemTileGrid(g[k].slice(0, REL_PREVIEW).map((a) => relTile(a, k)), 'album')}</section>`).join('');
  };
  const relSkeleton = () => `<div class="grid">${Array.from({ length: 6 }, () => '<div class="tile"><div class="art skeleton"></div><div class="skeleton relskel"></div></div>').join('')}</div>`;
  const bindRelSections = (box, pg, id) => {
    const g = relGroups(pg.albums);
    for (const [k] of REL_SECTIONS) { const sec = $(`[data-rel="${k}"]`, box); if (sec) bindItemTiles(sec, g[k].slice(0, REL_PREVIEW), 'album'); }
    $$('[data-relall]', box).forEach((b) => b.onclick = () => setView('releases', { id, section: b.dataset.slug }));
  };

