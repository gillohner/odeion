  // ---- Home (STEWARD-UX-HOME.md): everything Pinakes knows about music, one section per call ----
  const HOME_TITLES = { 'trending-songs': 'Trending songs', 'trending-albums': 'Trending albums', 'trending-artists': 'Trending artists', following: 'From people you follow', 'new-collections': 'New collections', tags: 'Tags to explore', 'similar-people': 'People with similar taste', concerts: 'Concerts near you', podcasts: 'Podcasts', yours: 'Yours on Pubky', new: 'New on Pubky' };
  const WINDOWS = [['24h', 'Today'], ['7d', 'This week'], ['30d', 'This month']];
  const keyAct = (el, fn) => {
    el.onkeydown = (e) => {
      if (e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.target !== el && e.target.closest('button, a, input, [role="button"]')) return;
      if (e.key === 'Enter' || (e.key === ' ' && !(focusByPointer && document.activeElement === el))) {
        e.preventDefault(); e.stopPropagation();
        if (fn) fn(e); else el.click();
      }
    };
  };
  const homeKind = (it) => (it.kind === 'track' ? 'song' : it.kind === 'playlist' || it.kind === 'Collection' ? 'collection' : it.kind);
  // A Discover item as a shared song row or tile.
  const asRow = (it) => {
    const pf = it.plays_from || null;
    const winSrc = pf && Array.isArray(it.sources)
      ? (it.sources.find((s) => s && s.service === pf.service && (!pf.url || s.url === pf.url))
         || it.sources.find((s) => s && s.service === pf.service))
      : null;
    const lib = it.in_library || null;
    const libWins = !pf ? !!lib : pf.service === 'library';
    const libAlbum = libWins && !it.album && !it.album_id && lib && lib.album && lib.album.title ? lib.album : null;
    const libArtist = libWins && lib && Array.isArray(lib.artists) && lib.artists.length
      ? lib.artists.map((a) => (typeof a === 'string' ? a : a && a.name)).filter(Boolean).join(', ')
      : null;
    const libId = (lib && lib.id != null)
      ? lib.id
      : (winSrc && winSrc.track_id != null ? winSrc.track_id : null);
    const winUri = (winSrc && winSrc.stream_uri) || it.playable || it.stream_uri || null;
    return {
      title: itemName(it),
      artist: it.artist || libArtist || null,
      album: it.album || (libAlbum && libAlbum.title) || (it.versions ? `${it.versions + 1} versions` : null),
      album_id: it.album_id || (libAlbum && libAlbum.id != null ? `lib-${libAlbum.id}` : null),
      // (a library song with no address on the web, `track:<id>`, is that library song: its page, and
      // its ⋯ asks which song it is instead of offering Wrong match?…)
      id: itemPageId(it.page || it.uri),
      page: it.page || it.uri,
      uri: libWins ? null : winUri,
      track_id: libWins ? libId : null,
      ep_id: it.ep_id || null,
      resume_ms: it.position_ms || it.resume_ms || 0,
      image: it.image,
      duration_ms: it.duration_ms || (winSrc && winSrc.duration_ms) || (libWins && lib && lib.duration_ms) || null,
      plays: it.plays_from || null,
      sources: Array.isArray(it.sources) && it.sources.length ? it.sources : null,
      entry_uris: Array.isArray(it.entry_uris) ? it.entry_uris : [],
      tags: it.tags || [],
      tagged_by: it.tagged_by || [],
      reason: it.reason || null,
      actor: it.actor || null,
    };
  };
  const asTile = (it) => ({ id: idOf(it.page || it.uri), title: itemName(it), image: it.image, year: [it.artist, it.reason].filter(Boolean).join(' · ') });
  const reasonLine = (it) => {
    if (!it.reason) return '';
    const actor = it.actor && it.actor.id && it.actor.name;
    if (actor && it.reason.endsWith(actor)) {
      const head = it.reason.slice(0, it.reason.length - actor.length);
      return `<div class="sub hreason"><span>${esc(head)}</span><button type="button" class="lnk hactor" data-hperson="${esc(it.actor.id)}">${esc(actor)}</button></div>`;
    }
    return `<div class="sub hreason">${esc(it.reason)}</div>`;
  };
  // A Home row that didn't answer has Try again: it asks for that row again in place, under a
  // placeholder of the row's own height (nothing below moves). A keyboard that pressed it stays
  // with the row: on its new Try again if it fails again, else on the row itself.
  const trackHomeAct = () => {
    let acted = false; const ctl = new AbortController();
    const mark = (e) => { if (e.repeat) return; acted = true; ctl.abort(); };
    if (navCtl) {
      if (navCtl.signal.aborted) ctl.abort();
      else navCtl.signal.addEventListener('abort', () => ctl.abort(), { once: true, signal: ctl.signal });
    }
    for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, mark, { capture: true, passive: true, signal: ctl.signal });
    return { acted: () => acted, stop: () => ctl.abort() };
  };
  // (`track`: pass false when the caller already uses holdFocus(el) instead of focusRetry, so no
  // extra trackHomeAct() document listeners are left unstopped)
  const retryOn = (el, again, track = true) => {
    const b = $('[data-hretry]', el);
    if (b) b.onclick = () => {
      const had = document.activeElement === b;
      const act = track && had ? trackHomeAct() : null;
      return again(had ? (track ? { act } : true) : null);
    };
  };
  const holdRow = (el) => { el.innerHTML = `<div class="skeleton" style="height:${Math.round(el.offsetHeight)}px"></div>`; };
  const focusRetry = (el, kept) => {
    const act = kept && kept.act;
    const typed = act ? act.acted() : false;
    if (act) act.stop();
    if (!kept || !el || !el.isConnected || typed || !lostFocus()) return;
    const b = $('[data-hretry]', el); if (b) { b.focus({ preventScroll: true }); return; }
    const row = el.closest('.section') || el;
    const mark = !row.hasAttribute('tabindex');
    const unmark = () => { row.removeAttribute('tabindex'); delete row.dataset.navfocus; };
    if (mark) { row.setAttribute('tabindex', '-1'); row.dataset.navfocus = ''; row.addEventListener('blur', unmark, { once: true }); }
    row.focus({ preventScroll: true });
    if (mark && document.activeElement !== row) { row.removeEventListener('blur', unmark); unmark(); }
  };
  // A Discover answer's items as drawn, for homeBody and bindHome alike (a tile's or a row's number is its place in its
  // own group). A whole page of several kinds (full) has one group per kind, in this order, a shared collection's post
  // with the other collections; a Home row keeps one grid and one list.
  const KIND_ORDER = ['Songs', 'Albums', 'Artists', 'Podcasts', 'Collections', 'People', 'Concerts', 'Links'];
  const TILE_NAMES = { album: 'Albums', artist: 'Artists', podcast: 'Podcasts', playlist: 'Collections', Collection: 'Collections' };
  const homeParts = (sec, full) => {
    const items = sec.items || [];
    const tiles = items.filter((it) => TILE_KINDS.includes(it.kind)).slice(0, full ? 60 : 12);
    const events = items.filter((it) => it.kind === 'concert' || it.kind === 'other').slice(0, full ? 60 : 6);
    const by = (list, nameOf) => (full ? KIND_ORDER.map((n) => [n, list.filter((it) => nameOf(it) === n)]).filter(([, l]) => l.length) : list.length ? [['', list]] : []);
    return {
      songs: items.filter((it) => it.kind === 'track'),
      tileGroups: by(tiles, (it) => TILE_NAMES[it.kind]),
      eventGroups: by(events, (it) => (sharedOf(it) ? 'Collections' : it.kind === 'concert' ? 'Concerts' : 'Links')),
    };
  };
  const dedupeTagCounts = (list) => {
    const counts = new Map();
    for (const entry of (list || [])) {
      const raw = Array.isArray(entry) ? entry[0] : entry;
      const c = Array.isArray(entry) ? (Number(entry[1]) || 0) : 0;
      const l = cleanTag(raw);
      if (!l) continue;
      counts.set(l, Math.max(counts.get(l) || 0, c));
    }
    return [...counts.entries()];
  };
  const homeBody = (sec, name, full) => {
    // (the reason is the Pinakes client's own words, a request URL or an HTTP body, the same on
    // every row when Pubky is down: it is the line's tooltip, so each row is one line with Try again;
    // a rate limit says to wait, so Try again isn't pressed over and over)
    if (sec.error) return `<p class="muted small hfail"><span title="${esc(sec.error)}">${isBusyError(sec.error) ? 'Pubky is busy. Wait a minute.' : 'Pubky did not answer.'}</span> <button class="btn sm again" type="button" data-hretry>Try again</button></p>`;
    // (the node's note already says "Sign in with Pubky Ring to see …": the button is "Sign in", as My
    // music's card; a full 44 px target on a phone, .lineact, as the Try again on the rows around it)
    if (sec.needs === 'pubky') return `<div class="card small">${esc(sec.note)} <button class="btn sm primary lineact" type="button" data-home-signin>Sign in</button></div>`;
    if (sec.needs === 'location') return `<div class="card small">${esc(sec.note)} <span class="row" style="gap:6px;display:inline-flex"><input class="input" data-city placeholder="Your city" style="width:180px"><button class="btn sm primary" data-city-save>Save</button></span></div>`;
    if (sec.needs === 'contact') return `<p class="muted small">${esc(sec.note)}</p>`;
    const partialLine = (s) => (s.partial ? '<p class="muted small hfail">Some of this could not be loaded. <button class="btn sm again" type="button" data-hretry>Try again</button></p>' : '');
    if (name === 'tags') {
      const tags = dedupeTagCounts(sec.tags);
      return (tags.length ? `<div class="chips">${tags.map(([l, c]) => tagChip(l, { count: c, attrs: `data-tag-open="${esc(l)}"`, title: `${l}: ${c} ${c === 1 ? 'person' : 'people'}` })).join('')}</div>` : `<p class="muted small">${esc(sec.note || '')}</p>`) + partialLine(sec);
    }
    const cols = sec.collections || [];
    const people = sec.people || [];
    if (!sec.items.length && !cols.length && !people.length) return `<p class="muted small">${esc(sec.note || 'Nothing yet.')}</p>${partialLine(sec)}`;
    const { songs, tileGroups, eventGroups } = homeParts(sec, full);
    const colTiles = cols.slice(0, full ? 60 : 8).map((c, k) => {
      const sub = c.reason || `${countOf(c.items, 'songs')}${c.user ? ` · ${authorName(c.user)}` : ''}`;
      const subHtml = c.reason ? esc(c.reason) : `${esc(countOf(c.items, 'songs'))}${c.user ? ` · ${authorKey(c.user)}` : ''}`;
      const play = c.user && c.id && (phoneMode() || can('library')) ? `<span class="tile-play" data-hcolplay="${k}" role="button" tabindex="0" title="Play" aria-label="Play ${esc(c.name || 'this collection')}">${icon('play')}</span>` : '';
      const art = mosaic(c.covers || [], c.name).replace(' aria-hidden="true"', '').replace(/<\/div>$/, () => `${play}</div>`);
      return `<div class="tile" data-hcol="${k}" tabindex="0" role="button" aria-label="${esc([c.name, sub].filter(Boolean).join(', '))}">${art}<div class="t">${esc(c.name)}</div><div class="a">${subHtml}</div></div>`;
    }).join('');
    // On a whole page (a tag page, a See all) the collections people share go into the same grid as the collection tiles
    // Pinakes knows, under Collections, so they flow on side by side: two grids put one tile on a row of its own at any
    // width. (A Home row keeps them apart from its album tiles: its kinds are not named)
    const colsInto = full && colTiles ? tileGroups.findIndex(([n]) => n === 'Collections') : -1;
    const colHtml = colTiles && colsInto < 0 ? `<div class="grid hcols">${colTiles}</div>` : '';
    const peopleHtml = people.length ? `<div class="list hpeople">${people.slice(0, full ? 60 : 8).map((p) => {
      const pTags = p.tags || [];
      const rest = Math.max(0, pTags.length - 3);
      const chips = pTags.slice(0, 3).map((l) => tagChip(l, { attrs: `data-tag-open="${esc(l)}"`, title: `#${l}` })).join('')
        + (rest > 0 ? `<button type="button" class="ptag ptag-more" data-persontag-more="${esc(p.id)}" aria-label="${rest} more tags for ${esc(p.name)}">+${rest}</button>` : '');
      const followLabel = `${p.following ? 'Following' : 'Follow'} ${p.name}`;
      const rowLabel = [p.name, p.reason].filter(Boolean).join(', ');
      const followBtn = !p.you && p.follow_known !== false && can('owner_music') ? `<button class="btn sm ${p.following ? '' : 'primary'}" type="button" data-hfollow="${esc(p.id)}" data-hpname="${esc(p.name)}" aria-pressed="${!!p.following}" aria-label="${esc(followLabel)}">${p.following ? `${icon('check')} Following` : `${icon('plus')} Follow`}</button>` : '';
      return `<div class="list-row clickable hperson-row" data-hperson="${esc(p.id)}" tabindex="0" role="button" aria-label="${esc(rowLabel)}"><div class="avatar hperson-av" style="background:hsl(${hue(p.id)} 35% 28%)">${p.avatar ? `<img src="${esc(imgSrc(p.avatar))}" alt="" loading="lazy" data-err="hide">` : ''}${esc(initials(p.name))}</div><div class="grow"><div class="name">${esc(p.name)}${p.you ? ' <span class="muted small">(you)</span>' : ''}</div><div class="sub">${esc(p.reason || '')}</div>${chips ? `<div class="chips hperson-tags">${chips}</div>` : ''}</div>${followBtn}</div>`;
    }).join('')}</div>` : '';
    const groups = [
      ['Songs', songs.length ? songRows(songs.slice(0, full ? 60 : 6).map(asRow), { numbers: 'index', ...(name === 'tag' ? { badge: true } : {}), under: reasonLine }) : ''],
      ...tileGroups.map(([n, list], g) => [n, `<div data-hgrid="${g}">${itemTileGrid(list.map(asTile), 'album').replace(/<\/div>$/, () => `${g === colsInto ? colTiles : ''}</div>`)}</div>`]),
      ['Collections', colHtml],
      ['People', peopleHtml],
      ...eventGroups.map(([n, list], g) => [n, `<div class="list" data-hevents="${g}">${list.map((it, k) => `<div class="list-row clickable" data-hopen="${k}" tabindex="0" role="${sharedOf(it) ? 'button' : 'link'}"><div class="grow"><div class="name">${esc(itemName(it))}</div><div class="sub">${esc([it.reason, it.description, it.site].filter(Boolean).join(' · '))}</div></div>${sharedOf(it) ? icon('chevron', 'ic right') : (webUrl(it.page || it.uri) ? icon('external') : '')}</div>`).join('')}</div>`]),
    ].filter(([, h]) => h);
    // A whole page of several kinds (a tag page, a Home row's See all) names each kind above its
    // own rows, so an album's tile and a shared collection's don't look alike; a Home row keeps them
    // unnamed under its own title. (Every collection, a tile, a shared one or a post, under one heading.)
    if (!full) return groups.map(([, h]) => h).join('') + partialLine(sec);
    groups.sort(([a], [b]) => KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b));
    const named = groups.reduce((acc, [l, h]) => { const last = acc[acc.length - 1]; if (last && last[0] === l) last[1] += h; else acc.push([l, h]); return acc; }, []);
    if (named.length < 2) {
      if (named.length === 1 && named[0][0] === 'Songs' && (songs.length > 1 || (selOn() && selOn().where === 'hsongs'))) {
        return `<section class="section" id="hsongs"><div class="section-head"></div>${named[0][1]}</section>` + partialLine(sec);
      }
      return named.map(([, h]) => h).join('') + partialLine(sec);
    }
    return named.map(([l, h]) => `<section class="section hkind"${l === 'Songs' ? ' id="hsongs"' : ''}><div class="section-head"><h3>${esc(l)}</h3></div>${h}</section>`).join('')
      + partialLine(sec);
  };
  // Tiles of discovered items (an item page's "Tagged alike on Pubky"), bound to the list they were
  // drawn from: a tile opens the item's page (a song's for a track), a podcast or a playlist its site
  // (the node has item pages for songs, albums and artists only), ▶ plays it
  // (a collection someone shares on Pubky, a post's own address, opens and plays here: its page, and its songs.
  // A bookmarked one the node can't name is of kind other, as any post is: one read as no collection is a plain link)
  const TILE_KINDS = ['album', 'artist', 'podcast', 'playlist', 'Collection'];
  const SIMILAR_KINDS = ['track', ...TILE_KINDS];
  // (no page of its own here: its site. One known only by its link, as every bookmark on a phone without a node, has a page when
  // the link is a song's; a link of a service that phone can't read, Spotify's or YouTube's, opens there)
  const podcastShowId = (it) => {
    if (!it || it.kind !== 'podcast' || podOff()) return null;
    if (typeof it.id === 'string' && it.id.startsWith('feed:')) return it.id;
    const raw = it.feed_url || (/^podcasts:show:(.+)$/.exec(it.uri || '') || [])[1] || null;
    if (raw) return raw.startsWith('feed:') ? raw : 'feed:' + b64u(raw);
    if (Array.isArray(it.also_on)) {
      const feed = it.also_on.find((a) => a && a.url && /^https?:/.test(a.url) && !/podcasts\.apple\.com|open\.spotify\.com|podcastindex\.org|overcast\.fm|pca\.st|castro\.fm|pocketcasts\.com|music\.amazon|youtube\.com/.test(a.url));
      if (feed) return 'feed:' + b64u(feed.url);
    }
    return null;
  };
  const playPodcastTile = async (it, anchor, o = {}) => {
    const sid = podcastShowId(it);
    if (!sid) return openDiscovered(it);
    { const z = onBrowser(o) ? BROWSER : zoneOf(o); const a = ownAsk(o, z); if (a !== o.ask) o = { ...o, ask: a || askQueue(z, o.how === 'next' || o.how === 'end') }; }
    if (!o.turn) { if (!isBrowser()) return withTurn(state.zone, o, (o2) => playPodcastTile(it, anchor, o2)); o = { ...o, turn: hereTurn() }; }
    const rw = readWait(zoneOf(o), it.title || '', o.turn && o.turn.signal, 20, o.how === 'next' || o.how === 'end');
    const late = () => o.how !== 'next' && o.how !== 'end' && (passedOver(o) || overtaken(o.ask));
    try {
      const show = await api('GET', `/podcasts/shows/${encodeURIComponent(sid)}`, undefined, { signal: rw.signal || (o.turn && o.turn.signal) });
      if (late()) return false;
      const playable = (show && show.tracks ? show.tracks : []).filter((t) => !!t.url).map((t) => ({ uri: t.url, title: t.title, artist: t.artist || show.creator || '', album: t.album || show.title || 'Podcasts', duration_ms: t.duration_ms || null, image: t.image || show.image || null, ep_id: t.ep_id || null, resume_ms: t.played ? 0 : (t.position_ms || 0) }));
      if (!playable.length) {
        if (navGen === (o.gen ?? navGen)) setView('podcast', { id: sid });
        return false;
      }
      if (!passedOver(o)) rw.keep();
      return await playSourceItems(playable, o.how !== 'next' && o.how !== 'end', o.how === 'next' ? 'next' : 'end', { ...o, shuffle: o.shuffle ?? false });
    } catch (e) {
      if ((!e || e.name !== 'AbortError') && !late()) toast(e.message || 'Could not load podcast', 'error');
      return false;
    } finally {
      rw.drop();
    }
  };
  const webOnly = (it) => {
    const u = libraryItemUri(it) || it.page || it.uri;
    const inLib = !!(it.in_library || (it.plays_from && it.plays_from.service === 'library'));
    if (it.kind === 'podcast') return !podcastShowId(it);
    return ['playlist', 'Collection', 'concert'].includes(it.kind)
      || (it.kind === 'other' && (discoverLinkKind(u) === 'other' || noPageHere(u)))
      || phoneWebOnly(u, { inLib, kind: it.kind });
  };
  const sharedOf = (it) => {
    if (!it || !['playlist', 'Collection', 'other'].includes(it.kind) || !canOpenShared()) return null;
    const ref = sharedCollectionRef(it.page) || sharedCollectionRef(it.uri);
    return ref && !notPlaylist(`${ref.user}/${ref.id}`) ? ref : null;
  };
  const openDiscovered = (it) => { const shared = sharedOf(it); if (shared) return setView('shared', shared); const sid = podcastShowId(it); if (sid) return setView('podcast', { id: sid, ...(it.feed_url ? { feed: it.feed_url } : {}) }); if (webOnly(it)) return openWebOrTell(it.page || it.uri); setView('item', { kind: linkSeg(it.kind, it.page || it.uri), id: idOf(it.page || it.uri) }); };
  const bindDiscoverTiles = (box, items) => {
    if (!box) return;
    $$('[data-tile]', box).forEach((b) => b.onclick = (e) => { if (e.target.closest('[data-tileplay]')) return; const it = items[Number(b.dataset.tile)]; if (it) openDiscovered(it); });
    $$('[data-tileplay]', box).forEach((b) => b.onclick = (e) => { e.stopPropagation(); const it = items[Number(b.dataset.tileplay)]; if (!it) return undefined; if (podcastShowId(it)) return playPodcastTile(it, b, { gen: navGen }); return phoneMode() ? playItemPage(it, b) : discoverPlay(it, null, b); });
  };
  // (`held`: the card is being drawn again, so its box going is not the person leaving it)
  let cityDraft = null; // { nav, val, focused, s, e, dir, held }
  const saveCityDraft = (root = main) => {
    const ci = $('[data-city]', root);
    if (!ci) return;
    cityDraft = ci.value || document.activeElement === ci
      ? { nav: navGen, val: ci.value, focused: document.activeElement === ci, s: ci.selectionStart, e: ci.selectionEnd, dir: ci.selectionDirection, held: true }
      : null;
  };
  // (`full` as homeBody was given it: the same groups, so a tile's number finds its item)
  const bindHome = (el, sec, full = false) => {
    const { songs, tileGroups, eventGroups } = homeParts(sec, full);
    const tileOf = (b, n) => { const g = tileGroups[Number(b.closest('[data-hgrid]').dataset.hgrid)]; return g && g[1][n]; };
    const cols = sec.collections || [];
    if (cols.length) fillAuthorNames(el);
    const songRowsList = (full ? songs.slice(0, 60) : songs).map(asRow);
    if (songs.length) bindSongRows(el, songRowsList, {});
    if (full && (songRowsList.length > 1 || (selOn() && selOn().where === 'hsongs'))) { const hs = $('#hsongs', el); if (hs) enableSelect(hs, songRowsList); }
    // Only this section's own tiles (an item page has other tile grids with their own handlers)
    $$('[data-hgrid] [data-tile]', el).forEach((b) => b.onclick = (e) => { if (e.target.closest('[data-tileplay]')) return; const it = tileOf(b, Number(b.dataset.tile)); if (it) openDiscovered(it); });
    $$('[data-hgrid] [data-tileplay]', el).forEach((b) => b.onclick = (e) => { e.stopPropagation(); const it = tileOf(b, Number(b.dataset.tileplay)); if (!it) return undefined; if (podcastShowId(it)) return playPodcastTile(it, b, { gen: navGen }); return phoneMode() ? playItemPage(it, b) : discoverPlay(it, null, b); });
    $$('[data-hcol]', el).forEach((b) => {
      const open = () => { const c = cols[Number(b.dataset.hcol)]; if (c) setView('shared', { user: c.user, id: c.id }); };
      b.onclick = (e) => { if (!e.target.closest('[data-hcolplay]')) open(); };
      keyAct(b, open);
    });
    $$('[data-hcolplay]', el).forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const c = cols[Number(b.dataset.hcolplay)];
        if (c) return playSharedCollection({ user: c.user, id: c.id }, { title: c.name }, b);
      };
      keyAct(b);
    });
    $$('[data-hperson]', el).forEach((b) => {
      const open = (e) => { if (e && e.target.closest('[data-tag-open],[data-persontag-more],[data-hfollow]')) return; if (e) e.stopPropagation(); setView('person', b.dataset.hperson); };
      b.onclick = open; if (b.classList.contains('hperson-row')) keyAct(b, () => setView('person', b.dataset.hperson));
    });
    const openPersonTagSheet = (pid, lbl = null, anchor = null) => {
      const person = (sec.people || []).find((x) => x.id === pid);
      if (!person) return;
      openTagSheet({
        title: person.name,
        kind: 'person',
        groups: [{ scope: 'song', name: 'Tags they use', ref: null, own: null, pub: { state: 'ok', tags: (person.tags || []).map((l) => [l, 0]), faces: {} } }],
        readOnlyCounts: true,
        focusLabel: lbl,
        returnFocus: anchor,
      });
    };
    $$('[data-persontag-more]', el).forEach((b) => b.onclick = (e) => { e.stopPropagation(); openPersonTagSheet(b.dataset.persontagMore, null, b); });
    $$('.hperson-tags', el).forEach((box) => {
      const row = box.closest('[data-hperson]');
      if (row) bindTagLongPress(box, (lbl, anchor) => openPersonTagSheet(row.dataset.hperson, lbl, anchor));
    });
    $$('[data-hfollow]', el).forEach((b) => b.onclick = async (e) => {
      e.stopPropagation();
      const pid = b.dataset.hfollow; const who = b.dataset.hpname || shortKey(pid); const on = b.getAttribute('aria-pressed') !== 'true';
      try {
        await api(on ? 'PUT' : 'DELETE', `/profiles/${pid}/follow`);
        profileCache.delete(pid); homeCache.clear();
        b.setAttribute('aria-pressed', String(on));
        b.setAttribute('aria-label', `${on ? 'Following' : 'Follow'} ${who}`);
        b.classList.toggle('primary', !on);
        b.innerHTML = on ? `${icon('check')} Following` : `${icon('plus')} Follow`;
        toast(on ? `Following ${who}` : `Not following ${who} any more`);
      } catch (er) { toast(er.message, 'error'); }
    });
    $$('[data-hopen]', el).forEach((r) => r.onclick = () => { const g = eventGroups[Number(r.closest('[data-hevents]').dataset.hevents)]; const it = g && g[1][Number(r.dataset.hopen)]; if (!it) return; const shared = sharedOf(it); if (shared) setView('shared', shared); else openWebOrTell(it.page || it.uri); });
    $$('[data-tag-open]', el).forEach((b) => b.onclick = (e) => { e.stopPropagation(); setView('tag', b.dataset.tagOpen); });
    $$('[data-home-signin]', el).forEach((b) => b.onclick = () => settingsAt('accounts', 'resign'));
    const cs = $('[data-city-save]', el);
    if (cs) {
      const ci = $('[data-city]', el);
      if (ci && cityDraft && cityDraft.nav === navGen) {
        if (cityDraft.val && ci.value !== cityDraft.val) ci.value = cityDraft.val;
        if (cityDraft.focused && lostFocus()) {
          ci.focus({ preventScroll: true });
          try { ci.setSelectionRange(cityDraft.s, cityDraft.e, cityDraft.dir || 'none'); } catch { /* no caret */ }
        }
        cityDraft = null;
      }
      needsText(ci, cs);
      if (ci) {
        ci.addEventListener('input', () => {
          cityDraft = ci.value ? { nav: navGen, val: ci.value, focused: document.activeElement === ci, s: ci.selectionStart, e: ci.selectionEnd, dir: ci.selectionDirection } : null;
        });
        ci.addEventListener('blur', () => { if (cityDraft && !cityDraft.held && ci.isConnected) cityDraft.focused = false; });
        ci.onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && !e.repeat && ci.value.trim()) cs.click(); };
      }
      cs.onclick = async () => { const city = ci ? ci.value.trim() : ''; if (!city) return; try { const l = await api('PUT', '/home/location', { city }); cityDraft = null; homeCache.clear(); toast(`Concerts near ${l.label}`); render(); } catch (e) { toast(e.message, 'error'); } };
    }
  };
  const HOME_ROW_DEFS = [
    ['listening', 'Listening now'],
    ['played', 'Recently played'],
    ['collections', 'Your collections'],
    ['added', 'Recently added'],
    ['svc-lists', 'Your collections on your services'],
    ['svc-albums', 'Your albums on your services'],
    ['forgotten', 'Forgotten bookmarks'],
    ['yours', 'Yours on Pubky'],
    ['svc-new', 'New from artists you like'],
  ];
  const HOME_ROW_IDS = HOME_ROW_DEFS.map(([k]) => k);
  const DISCOVER_ROW_DEFS = [
    ['svc-new', 'New from artists you like'],
    ['svc-discover', 'Suggested on TIDAL'],
    ['lb', 'Recommended for you'],
    ['following', 'From people you follow'],
    ['new-collections', 'New collections'],
    ['tags', 'Tags to explore'],
    ['trending-songs', 'Trending songs', { windows: true, h: 300 }],
    ['trending-albums', 'Trending albums', { windows: true }],
    ['trending-artists', 'Trending artists', { windows: true }],
    ['similar-people', 'People with similar taste', { h: 120 }],
    ['concerts', 'Concerts near you', { h: 80 }],
    ['podcasts', 'Podcasts'],
    ['new', 'New on Pubky', { h: 120 }],
  ];
  const DISCOVER_ROW_IDS = DISCOVER_ROW_DEFS.map(([k]) => k);
  const discoverDefs = () => {
    const svcOk = (phoneMode() || can('own_play') || can('owner_music')) && offers('service-library');
    const ownerNode = !phoneMode() && can('owner_music');
    return DISCOVER_ROW_DEFS.filter(([k]) => (!phoneMode() || k !== 'concerts') && (!k.startsWith('svc-') || svcOk) && (k !== 'lb' || ownerNode));
  };
  // Keep saved row order and insert newly added rows near their natural default neighbours
  const orderLayoutRows = (defs, savedOrder) => {
    const known = defs.map(([k]) => k);
    const base = (savedOrder || []).filter((k) => known.includes(k));
    if (!base.length) return known;
    const out = [...base];
    for (let i = 0; i < known.length; i++) {
      const k = known[i];
      if (out.includes(k)) continue;
      let at = 0;
      for (let j = i - 1; j >= 0; j--) {
        const p = out.indexOf(known[j]);
        if (p >= 0) { at = p + 1; break; }
      }
      out.splice(at, 0, k);
    }
    return out;
  };
  const mergeForeignLayoutIds = (defs, oldLay, next) => {
    const known = new Set(defs.map(([k]) => k));
    const keepOrder = ((oldLay && oldLay.order) || []).filter((k) => !known.has(k));
    const keepHidden = ((oldLay && oldLay.hidden) || []).filter((k) => !known.has(k));
    return { order: [...(next.order || []), ...keepOrder], hidden: [...new Set([...(next.hidden || []), ...keepHidden])] };
  };
  const effectiveDiscoverLayout = (prefs) => {
    const dl = prefs && prefs.discover_layout;
    const dv = dl && dl.value;
    if (dl && (dl.applies === 'yours' || (dv && ((dv.order && dv.order.length) || (dv.hidden && dv.hidden.length))))) {
      return { order: dv.order || [], hidden: dv.hidden || [] };
    }
    const hv = (prefs && prefs.home_layout && prefs.home_layout.value) || {};
    const dSet = new Set(DISCOVER_ROW_IDS);
    return {
      order: (hv.order || []).filter((k) => dSet.has(k)),
      hidden: (hv.hidden || []).filter((k) => dSet.has(k)),
    };
  };
  const loadLayoutPrefs = async () => {
    if (state.prefsLayouts) return state.prefsLayouts;
    const p = await api('GET', '/me/prefs').catch(() => null);
    if (p) {
      state.prefsCache = { at: Date.now(), v: p };
      const home = (p.home_layout && p.home_layout.value) || { order: [], hidden: [] };
      const discover = effectiveDiscoverLayout(p);
      state.prefsLayouts = { home, discover, raw: p };
      return state.prefsLayouts;
    }
    if (phoneMode()) return { home: { order: [], hidden: [] }, discover: { order: [], hidden: [] }, raw: null };
    const [home, disc] = await Promise.all([
      api('GET', '/home/layout').catch(() => ({ order: [], hidden: [] })),
      api('GET', '/discover/layout').catch(() => ({ order: [], hidden: [] })),
    ]);
    const discover = ((disc.order && disc.order.length) || (disc.hidden && disc.hidden.length)) ? disc : {
      order: (home.order || []).filter((k) => DISCOVER_ROW_IDS.includes(k)),
      hidden: (home.hidden || []).filter((k) => DISCOVER_ROW_IDS.includes(k)),
    };
    state.prefsLayouts = { home, discover, raw: null };
    return state.prefsLayouts;
  };
  const normMediaIds = (u) => {
    const out = [];
    if (!u) return out;
    const s = String(u).trim();
    out.push(s, s.toLowerCase());
    const tm = s.match(/(?:^|tidal\.com\/(?:browse\/)?)(track|album)[:/](\d+)/i);
    if (tm) out.push(`tidal:${tm[1].toLowerCase()}:${tm[2]}`);
    const qm = s.match(/(?:^|qobuz(?::|\.com\/))(track|album)[:/]([A-Za-z0-9]+)/i);
    if (qm) out.push(`qobuz:${qm[1].toLowerCase()}:${qm[2]}`);
    return out;
  };
  const itemAllIds = (it) => [it.uri, it.page, it.url, it.playable, it.id && it._svc ? `${it._svc}:${it.id}` : it.id, ...(it.also_on || []).map((a) => a && a.uri)].flatMap(normMediaIds);
  const savedSetFor = (svcKey) => {
    const set = new Set();
    for (const u of (state.favUris || [])) for (const x of normMediaIds(u)) set.add(x);
    for (const t of (svcHomeKept(svcKey) || [])) for (const x of itemAllIds(t)) set.add(x);
    return set;
  };
  const isKnownOrBookmarkedTrack = (it) => {
    if (!it) return false;
    const k = (it.kind || '').toLowerCase();
    if (k && k !== 'track' && k !== 'song') return false;
    if (it.in_library != null || it.library_track_id != null) return true;
    const set = savedSetFor('svc-tracks');
    if (!set.size) return false;
    return itemAllIds(it).some((x) => set.has(x));
  };
  const normAlbumKey = (title, artist) => {
    const t = String(title || '').trim().toLowerCase();
    const a = String(artist || '').trim().toLowerCase();
    return t && a ? `${a}\0${t}` : '';
  };
  const isKnownOrSavedAlbum = (it) => {
    if (!it) return false;
    if (it.in_library != null || it.library_album_id != null) return true;
    const key = normAlbumKey(it.title || it.name, it.creator || it.artist);
    if (key) {
      if ((state.libAlbumKeys || []).includes(key)) return true;
      if (Array.isArray(state.albums) && state.albums.some((a) => normAlbumKey(a.title, a.album_artist || a.artist) === key)) return true;
      if ((svcHomeKept('svc-albums') || []).some((a) => normAlbumKey(a.title || a.name, a.creator || a.artist) === key)) return true;
    }
    const set = savedSetFor('svc-albums');
    if (!set.size) return false;
    return itemAllIds(it).some((x) => set.has(x));
  };
  let layoutFocus = null;
  const setLayoutFocus = (view, kind, key, had) => {
    if (layoutFocus && layoutFocus.act) layoutFocus.act.stop();
    layoutFocus = had ? { gen: navGen, view, kind, key: key ?? null, act: watchAct(true) } : null;
  };
  const applyLayoutFocus = (root, view, btnPrefix, editBtnId, onlyEditBtn = false) => {
    const f = layoutFocus;
    if (!f) return;
    if (f.gen !== navGen || f.view !== view) { if (f.act) f.act.stop(); layoutFocus = null; return; }
    if (onlyEditBtn && f.kind !== 'editBtn') return;
    if (f.act && f.act.acted()) { f.act.stop(); layoutFocus = null; return; }
    if (!lostFocus()) { if (f.act) f.act.stop(); layoutFocus = null; return; }
    const escKey = f.key != null ? CSS.escape(String(f.key)) : null;
    const showInput = escKey ? $(`[data-${btnPrefix}show="${escKey}"]`, root) : null;
    const row = showInput ? showInput.closest('.list-row') : null;
    const pick = (...cands) => cands.find((el) => el && !el.disabled && el.getClientRects().length);
    let to = null;
    if (f.kind === 'editBtn') {
      to = $(`#${editBtnId}`, main);
    } else if (f.kind === 'done') {
      to = $(`#${btnPrefix}done`, root);
    } else if (f.kind === 'show') {
      to = (row && $(`[data-${btnPrefix}show="${escKey}"]`, row)) || $(`#${btnPrefix}done`, root);
    } else if (f.kind === 'up' || f.kind === 'down') {
      const opp = f.kind === 'up' ? 'down' : 'up';
      to = row
        ? pick($(`[data-${btnPrefix}${f.kind}]`, row), $(`[data-${btnPrefix}${opp}]`, row), $(`[data-${btnPrefix}show]`, row), $(`#${btnPrefix}done`, root))
        : $(`#${btnPrefix}done`, root);
    }
    if (to) to.focus({ preventScroll: true });
    if (f.act) f.act.stop();
    layoutFocus = null;
  };
  const renderLayoutEditor = (id, title, ordered, defs, lay, btnPrefix) => {
    const rowOf = (k) => defs.find(([x]) => x === k);
    const showRow = (k) => !(lay.hidden || []).includes(k);
    return `<section class="section homeedit" id="${id}"><div class="section-head"><h3>${esc(title)}</h3><button class="btn sm primary" id="${btnPrefix}done">Done</button></div><div class="list compact">${ordered.map((k, i) => `<div class="list-row"><label class="grow"><input type="checkbox" data-${btnPrefix}show="${k}" ${showRow(k) ? 'checked' : ''}> ${esc(rowOf(k)[1])}</label><button class="icon-btn" data-${btnPrefix}up="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Move ${esc(rowOf(k)[1])} up">${icon('chevron', 'ic up')}</button><button class="icon-btn" data-${btnPrefix}down="${i}" ${i === ordered.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(rowOf(k)[1])} down">${icon('chevron')}</button></div>`).join('')}</div></section>`;
  };
  const wireLayoutEditor = (root, { id, view, defs, ordered, lay, btnPrefix, editBtnId, stateKey, savedKey, editKey, prefKey, preserveForeign = false }) => {
    const saveLayout = (next) => {
      if (!state[savedKey]) state[savedKey] = state[stateKey];
      state[stateKey] = next;
      state.prefsLayouts = null;
      const gen = navGen;
      render();
      const send = preserveForeign ? mergeForeignLayoutIds(defs, state[savedKey] || lay, next) : next;
      const pendKey = `${prefKey}Pending`;
      const savKey = `${prefKey}Saving`;
      state[pendKey] = send;
      if (state[savKey]) return;
      state[savKey] = (async () => {
        while (state[pendKey]) {
          const body = state[pendKey]; state[pendKey] = null;
          try {
            const p = await api('PUT', '/me/prefs', { [prefKey]: body });
            state.prefsCache = { at: Date.now(), v: p };
            state.prefsLayouts = null;
            state[savedKey] = (p[prefKey] && p[prefKey].value) || body;
          } catch (e) {
            toast(e.message, 'error');
            if (!state[pendKey]) {
              state[stateKey] = state[savedKey];
              if (state.view === view) {
                if (gen === navGen) {
                  const curEdit = $(`#${id}`, main);
                  const ae = document.activeElement;
                  if (curEdit && curEdit.contains(ae)) {
                    const row = ae.closest('.list-row');
                    const showEl = row && $(`[data-${btnPrefix}show]`, row);
                    const key = showEl ? showEl.dataset[`${btnPrefix}show`] : null;
                    const kind = ae.id === `${btnPrefix}done` ? 'done'
                      : ae.dataset[`${btnPrefix}show`] ? 'show'
                        : ae.dataset[`${btnPrefix}up`] != null ? 'up'
                          : ae.dataset[`${btnPrefix}down`] != null ? 'down' : null;
                    if (kind) setLayoutFocus(view, kind, key, true);
                  } else if (ae && ae.id === editBtnId) {
                    setLayoutFocus(view, 'editBtn', null, true);
                  }
                }
                render();
              }
            }
          }
        }
        state[savKey] = null;
      })();
    };
    const dn = $(`#${btnPrefix}done`, root); if (dn) dn.onclick = () => { setLayoutFocus(view, 'editBtn', null, document.activeElement === dn); state[editKey] = false; render(); };
    $$(`[data-${btnPrefix}show]`, root).forEach((c) => c.onchange = () => {
      const key = c.dataset[`${btnPrefix}show`];
      setLayoutFocus(view, 'show', key, document.activeElement === c);
      const hidden = new Set(lay.hidden || []);
      if (c.checked) hidden.delete(key); else hidden.add(key);
      saveLayout({ order: ordered, hidden: [...hidden] });
    });
    const move = (i, d, btn) => {
      setLayoutFocus(view, d < 0 ? 'up' : 'down', ordered[i], document.activeElement === btn);
      const o = [...ordered]; const [x] = o.splice(i, 1); o.splice(i + d, 0, x);
      saveLayout({ order: o, hidden: lay.hidden || [] });
    };
    $$(`[data-${btnPrefix}up]`, root).forEach((b) => b.onclick = () => move(Number(b.dataset[`${btnPrefix}up`]), -1, b));
    $$(`[data-${btnPrefix}down]`, root).forEach((b) => b.onclick = () => move(Number(b.dataset[`${btnPrefix}down`]), 1, b));
    applyLayoutFocus(root, view, btnPrefix, editBtnId);
  };
  const renderDiscover = async (box, api, ordered, lay, editOpen) => {
    if (!box) return;
    const gen = navGen;
    const win = state.discoverWindow || state.homeWindow || '7d';
    const here = () => gen === navGen && state.view === 'search' && !(state.viewArg && state.viewArg.q) && box.isConnected;
    const defs = discoverDefs();
    const rowOf = (k) => defs.find(([x]) => x === k);
    const svcAllowed = () => (phoneMode() || can('own_play') || can('owner_music')) && offers('service-library');
    const showRow = (k) => !(lay.hidden || []).includes(k) && !!rowOf(k);
    const visible = ordered.filter(showRow);
    const PUBKY_DISC = ['following', 'new-collections', 'tags', 'similar-people', 'trending-songs', 'trending-albums', 'trending-artists', 'concerts', 'podcasts', 'new'];
    const secHtml = (k) => {
      const [, title, opts = {}] = rowOf(k);
      if (k.startsWith('svc-')) return svcHomeSec(k, filterNewSvcItems(k, svcHomeKept(k, 'ex-') || []), 'ex-');
      if (k === 'lb') return '<div id="ex-lbwrap" hidden></div>';
      return `<section class="section" id="ex-${k}" ${homeCount('f:ex:' + k, undefined, 0) ? 'hidden' : ''}><div class="section-head"><h3>${esc(title)}</h3>${opts.windows ? `<span class="chips win" ${win !== '7d' || homeCount('w:ex:' + k, undefined, 1) ? '' : 'hidden'}>${WINDOWS.map(([w, l]) => `<button class="chip ${w === win ? 'on' : ''}" data-win="${w}">${l}</button>`).join('')}</span>` : ''}<button class="link" data-seeall="${k}" ${homeCount('s:ex:' + k, undefined, 1) ? '' : 'hidden'}>See all</button></div><div class="hbody"><div class="skeleton" style="height:${homeCount('h:ex:' + k, undefined, opts.h || 140)}px"></div></div></section>`;
    };
    const editHtml = editOpen ? renderLayoutEditor('ex-edit', 'Rows on Discover', ordered, defs, lay, 'd') : '';
    box.innerHTML = editHtml + visible.map(secHtml).join('');
    if (editOpen) wireLayoutEditor(box, { id: 'ex-edit', view: 'search', defs, ordered, lay, btnPrefix: 'd', editBtnId: 'dedit', stateKey: 'discoverLayout', savedKey: 'discoverSaved', editKey: 'discoverEdit', prefKey: 'discover_layout', preserveForeign: true });
    $$('[data-win]', box).forEach((b) => b.onclick = () => { state.discoverWindow = b.dataset.win; state.homeWindow = b.dataset.win; render(); });
    $$('[data-seeall]', box).forEach((b) => b.onclick = () => setView('home-section', { section: b.dataset.seeall, window: win, from: 'search' }));

    const warmDedup = () => {
      const ps = [];
      const hasSvcLib = !state.sources || state.sources.some((s) => s.enabled && SVC_LIB.some(([id]) => id === s.id));
      const f = offers('bookmarks') && can('collections') && ensureFavourites();
      if (f) ps.push(f);
      if (svcAllowed() && hasSvcLib && !isOffline()) {
        if (!(svcHomeKept('svc-tracks') || []).length) ps.push(loadSvcRecentBookmarks().catch(() => {}));
        if (!(svcHomeKept('svc-albums') || []).length) {
          const albKey = svcHomeKey('svc-albums');
          ps.push(Promise.all(SVC_LIB.map(([svc]) => svcHomeAsk(svc, 'albums').catch(() => null))).then((lists) => {
            if (albKey !== svcHomeKey('svc-albums')) return;
            const items = interleave(lists.filter(Boolean)).slice(0, 12);
            try { if (items.length) localStorage.setItem(albKey, JSON.stringify(items)); } catch { /* blocked store */ }
          }).catch(() => {}));
        }
      }
      return ps.length ? Promise.all(ps) : Promise.resolve();
    };
    const dedupReady = warmDedup();

    loadSvcHome(box, 'search', visible.filter((k) => k.startsWith('svc-')), undefined, 'ex-', dedupReady);

    if (visible.includes('lb') && !phoneMode() && can('owner_music')) {
      Promise.all([api('GET', '/listenbrainz'), dedupReady]).then(async ([lb]) => {
        const wrap = $('#ex-lbwrap', box);
        if (!here()) return;
        if (!lb || !lb.connected) { if (wrap) wrap.remove(); return; }
        const recs = await api('GET', '/listenbrainz/recommendations?limit=25');
        const filtered = (recs || []).filter((x) => !isKnownOrBookmarkedTrack(x)).slice(0, 10);
        if (!wrap || !here()) return;
        if (!filtered.length) { wrap.remove(); return; }
        const songs = filtered.map((x, k) => ({ no: k + 1, title: itemName(x), artist: x.artist, image: x.image, page: x.page || x.uri, uri: x.playable || null, id: idOf(x.uri) }));
        wrap.innerHTML = `<section class="section fadein" id="ex-lb"><div class="section-head"><h3>Recommended for you</h3><span class="muted small">from your ListenBrainz listens</span></div>${songRows(songs, { numbers: 'index' })}</section>`;
        wrap.hidden = false;
        bindSongRows($('#ex-lb', box), songs, {});
      }).catch(() => { const wrap = $('#ex-lbwrap', box); if (wrap && here()) wrap.remove(); });
    }

    const pubkyFail = new Map();
    let pubkyAsking = 0;
    const failLine = () => {
      if (!here()) return null;
      const names = visible.filter((k) => pubkyFail.has(k) && $(`#ex-${k} .hbody`, box));
      if (!names.length) return null;
      const tr = win === '7d' ? -1 : names.findIndex((k) => k.startsWith('trending'));
      if (tr > 0) names.unshift(names.splice(tr, 1)[0]);
      const asking = (k) => PUBKY_DISC.includes(k) && !pubkyFail.has(k) && $(`#ex-${k}:not([hidden]) .hbody > .skeleton`, box);
      const inTrend = names[0].startsWith('trending');
      const waits = visible.slice(0, visible.indexOf(names[0])).some((k) => (win === '7d' || !inTrend || k.startsWith('trending')) && asking(k))
        || (win !== '7d' && !inTrend && visible.some((k) => k.startsWith('trending') && asking(k)));
      if (waits) return null;
      const at = document.activeElement;
      let moved = false; let lead = null;
      names.forEach((name, i) => {
        const el = $(`#ex-${name} .hbody`, box); const sect = el.parentElement;
        const wins = $(`#ex-${name} .section-head .chips.win`, box);
        if (wins && wins.contains(at) && (i || win === '7d')) moved = true;
        homeCount('w:ex:' + name, 0); homeCount('f:ex:' + name, i ? 1 : 0);
        const see = $(`#ex-${name} [data-seeall]`, box); if (see) see.hidden = true;
        if (i) { if (el.contains(at)) moved = true; el.innerHTML = ''; sect.hidden = true; return; }
        lead = el;
        const why = [...new Set(names.map((k) => pubkyFail.get(k)))].join('\n');
        const b = $('[data-hretry]', el); const had = !!b && b.parentElement.querySelector('[title]') && b.parentElement.querySelector('[title]').title === why;
        if (!had) { if (b && b === at) moved = true; el.innerHTML = homeBody({ error: why }, name, false); el.parentElement.classList.add('fadein'); }
        sect.hidden = false;
        if (wins) wins.hidden = win === '7d';
        retryOn(el, askAgain);
        homeCount('h:ex:' + name, Math.round(el.offsetHeight)); if (see) homeCount('s:ex:' + name, 0);
      });
      if (moved && lead) { const rb = $('[data-hretry]', lead); if (rb) rb.focus(); }
      return lead;
    };
    const noContact = (s) => {
      if (!here()) return;
      if (!$('#ex-needcontact', box)) {
        const first = visible.filter((k) => PUBKY_DISC.includes(k)).map((k) => document.getElementById('ex-' + k)).find(Boolean) || s;
        const act = can('settings') ? ' <button class="btn sm lineact" type="button">Add it</button>' : '';
        const text = can('settings')
          ? 'Trending music, tags and picks from people on Pubky show up here once an email or website is set.'
          : 'Trending music, tags and picks from people on Pubky aren\u2019t set up yet.';
        first.insertAdjacentHTML('beforebegin', `<section class="section fadein" id="ex-needcontact"><div class="card small">${esc(text)}${act}</div></section>`);
        const btn = $('#ex-needcontact button', box);
        if (btn) btn.onclick = openContact;
      }
      s.remove();
    };
    const loadOne = (name) => Promise.all([loadHomeSection(name, name.startsWith('trending') ? win : null, undefined, '/discover/explore'), dedupReady]).then(([sc]) => {
      const el = $(`#ex-${name} .hbody`, box); if (!el || !here()) return;
      if (sc.needs === 'contact') { noContact(el.parentElement); if (pubkyFail.size && !pubkyAsking) failLine(); return; }
      if (sc.error) { pubkyFail.set(name, sc.error); if (!pubkyAsking) failLine(); return; }
      pubkyFail.delete(name);
      if (['trending-songs', 'new', 'following'].includes(name)) {
        sc = { ...sc, items: (sc.items || []).filter((it) => !isKnownOrBookmarkedTrack(it)) };
      }
      if (name === 'tags') sc = { ...sc, tags: dedupeTagCounts(sc.tags) };
      const empty = !sc.needs && !sc.partial && !(sc.items || []).length && !(sc.tags || []).length && !(sc.collections || []).length && !(sc.people || []).length;
      if (empty && !(name.startsWith('trending') && win !== '7d')) {
        homeCount('f:ex:' + name, 1);
        el.parentElement.remove();
        if (pubkyFail.size && !pubkyAsking) failLine();
        return;
      }
      homeCount('f:ex:' + name, 0);
      saveCityDraft(el);
      el.innerHTML = homeBody(sc, name, false); el.parentElement.hidden = false; el.parentElement.classList.add('fadein'); bindHome(el, sc);
      if (sc.partial) retryOn(el, (kept) => { holdRow(el); loadOne(name).then(() => { const b2 = $(`#ex-${name} .hbody`, box); if (b2) focusRetry(b2, kept); }); });
      const wins = $(`#ex-${name} .section-head .chips.win`, box);
      if (wins) { wins.hidden = false; homeCount('w:ex:' + name, 1); }
      const see = $(`#ex-${name} [data-seeall]`, box);
      if (see) see.hidden = !(sc.items.length > 6 || sc.tags.length > 20 || (sc.collections && sc.collections.length > 8) || (sc.people && sc.people.length > 8));
      homeCount('h:ex:' + name, Math.round(el.offsetHeight)); if (see) homeCount('s:ex:' + name, see.hidden ? 0 : 1);
      if (pubkyFail.size && !pubkyAsking) failLine();
    });
    const askAgain = (kept) => {
      const names = [...pubkyFail.keys()]; const lead = failLine(); pubkyFail.clear();
      if (lead) holdRow(lead);
      pubkyAsking++;
      Promise.all(names.map((n) => loadOne(n).catch((e) => console.error(e)))).then(() => {
        pubkyAsking--; if (pubkyAsking) return;
        const line = failLine();
        if (kept) focusRetry(line || (lead && lead.isConnected ? lead : null), kept);
      });
    };
    await Promise.all(visible.filter((k) => PUBKY_DISC.includes(k)).map((k) => loadOne(k)));
  };
  const homeCache = new Map(); // base|section|window → { at, sec }
  let homeCacheGen = 0;
  { const clear = homeCache.clear.bind(homeCache); homeCache.clear = () => { homeCacheGen++; clear(); }; }
  const loadHomeSection = async (name, window, limit, base = '/home') => {
    const key = `${base}|${name}|${window || ''}|${limit || ''}`; const c = homeCache.get(key);
    if (c && Date.now() - c.at < 60000) return c.sec;
    const gen = homeCacheGen;
    const sec = await api('GET', `${base}/${name}?${new URLSearchParams({ ...(window ? { window } : {}), ...(limit ? { limit } : {}) })}`).catch((e) => ({ section: name, items: [], tags: [], error: e.message }));
    sec.items = sec.items || []; sec.tags = sec.tags || [];
    // "Needs a contact / a sign-in" answers are not kept: they change as soon as the owner acts
    if (gen === homeCacheGen && !sec.error && !sec.needs && !sec.partial) homeCache.set(key, { at: Date.now(), sec });
    return sec;
  };
  const mins = (ms) => { if (ms && ms < 60000) return `${Math.round(ms / 1000)} s`; const m = Math.round((ms || 0) / 60000); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
  // Someone's shared collection as song rows, each where it plays from here. A web page or a post plays
  // nowhere: its card, in its place (review of #155, M4); an unmatched MusicBrainz search keeps its words
  const linkCardRow = (no, uri, kind = 'link') => (kind === 'link' && mbSearchWords(uri)
    ? { no, card: true, search: true, title: mbSearchWords(uri), page: uri }
    : { no, card: true, title: (() => { try { return new URL(uri).hostname.replace(/^www\./, ''); } catch { return uri; } })(), page: uri });
  const sharedSongs = (sp) => ((sp.play_from && sp.play_from.items) || []).map((r, k) => {
    const e = sp.entries && sp.entries[k];
    if (e && (e.kind === 'link' || e.kind === 'post')) return linkCardRow(k + 1, e.uri, e.kind);
    const lib = r.plays_from && r.plays_from.service === 'library';
    return { no: k + 1, title: itemName({ title: r.title, site: r.site, uri: r.uri, plays: r.plays_from }), artist: r.artist, album: r.album || '', album_id: r.album_id || null, image: r.image, duration_ms: r.duration_ms, track_id: lib ? r.track_id : null, uri: r.stream_uri || null, page: r.page || r.uri, id: idOf(r.uri), plays: r.plays_from, pinned: !!(r.pin && !r.pin_unavailable), unavailable: r.plays_from ? null : (r.reason || 'Not on your connected services') };
  });
  const SHARED_GONE = 'This collection isn’t shared any more.'; const SHARED_NONE = 'This post is not a collection.';
  // Play on a shared collection's tile or row: the songs its page shows that play here; the others are left
  // out and said, as Play on a collection of your own does
  const playSharedCollection = async (shared, it, anchor, o = {}) => {
    const gen = o.gen ?? navGen;
    const add = o.how === 'next' || o.how === 'end';
    const late = () => !add && overtaken(o.ask); // (an add always goes)
    if (!onBrowser(o) && !needZone(zoneOf(o), { play: !add, gen, ref: o.ref })) return false;
    { const z = onBrowser(o) ? BROWSER : zoneOf(o); const a = ownAsk(o, z); if (a !== o.ask) o = { ...o, ask: a || askQueue(z, add) }; }
    if (!o.turn) {
      if (!isBrowser()) return withTurn(state.zone, { ...o, gen }, (o2) => playSharedCollection(shared, it, anchor, o2));
      o = { ...o, turn: hereTurn(), gen };
    }
    const rw = add ? null : readWait(zoneOf(o), it.title || '', o.turn.signal);
    try {
      const sp = await api('GET', `/shared/${shared.user}/playlists/${shared.id}`, undefined, { signal: (rw && rw.signal) || o.turn.signal });
      if (late()) return false;
      const songs = sharedSongs(sp).filter((t) => !t.card); const plays = (t) => t.track_id != null || !!t.uri;
      const here = songs.filter(plays); const left = elsewhereWords(songs.filter((t) => !plays(t)).map((t) => t.plays)); const name = sp.summary.name;
      if (!here.length) { toast(`${left ? `${left}; nothing` : 'Nothing'} in “${name}” plays here`, 'error'); return false; }
      if (left) toast(`${left}; left out of the queue`);
      if (rw) rw.keep();
      return await playSongs(here, 0, o.how || 'replace', null, anchor, undefined, o);
    } catch (e) {
      if (e.status === 422) noPlaylist(shared);
      if (e.name !== 'AbortError' && !late()) toast(e.status === 404 ? SHARED_GONE : e.status === 422 ? SHARED_NONE : e.message, 'error');
      return false;
    } finally {
      if (rw) rw.drop();
    }
  };
  // Someone's shared collections, on their page and their Shared by list, as the tiles a tag page and Following show:
  // one look for a shared collection everywhere, and ▶ plays one in a tap (that answer has no covers: its monogram)
  const sharedColTiles = (list, user, attr) => `<div class="grid hcols">${list.map((p) => {
    const sub = [plCount(p), p.description].filter(Boolean).join(' · ');
    const play = user && p.id && (phoneMode() || can('library')) ? `<span class="tile-play" data-shtplay role="button" tabindex="0" title="Play" aria-label="Play ${esc(p.name || 'this collection')}">${icon('play')}</span>` : '';
    const art = mosaic(p.covers || [], p.name).replace(' aria-hidden="true"', '').replace(/<\/div>$/, () => `${play}</div>`);
    return `<div class="tile" ${attr}="${esc(p.id)}" tabindex="0" role="button" aria-label="${esc([p.name, sub].filter(Boolean).join(', '))}">${art}<div class="t">${esc(p.name)}</div><div class="a">${esc(sub)}</div></div>`;
  }).join('')}</div>`;
  const bindSharedColTiles = (scope, user, attr) => $$(`[${attr}]`, scope).forEach((t) => {
    const ref = { user, id: t.getAttribute(attr) };
    const open = () => setView('shared', ref);
    t.onclick = (e) => { if (!e.target.closest('[data-shtplay]')) open(); };
    keyAct(t, open);
    const b = $('[data-shtplay]', t);
    if (b) { b.onclick = (e) => { e.stopPropagation(); return playSharedCollection(ref, { title: $('.t', t).textContent }, b); }; keyAct(b); }
  });
  // `o.shuffle` (a page's Play or Shuffle): what is found loads with that mode, as the page's songs would;
  // `o.how` ('next', 'end'): where it goes, else in place of the queue. On a node zone the finding takes
  // the zone's turn first, so what it loads keeps its place among the zone's other changes (and its zone)
  const discoverPlay = async (it, v, anchor, o = {}) => {
    if (o.start === undefined) o = { ...o, start: anchor && state.startAnchor && state.startAnchor.el === anchor ? state.startAnchor : null };
    const gen = o.gen ?? navGen;
    const replace = !o.how || o.how === 'replace'; const at = replace ? 'end' : o.how;
    const add = !replace && at !== 'now';
    if (v) return playSourceItems([{ uri: v.uri, title: it.title || '', artist: it.artist || '', album: '', duration_ms: null, image: it.image || null }], replace, at, { ...o, gen });
    const shared = sharedOf(it);
    if (shared) return playSharedCollection(shared, it, anchor, { ...o, gen });
    // (the app without a node has no /discover/play: the item's own page says what plays)
    if (phoneMode()) return playItemPage(it, anchor, { ...o, gen, tell: true });
    // (no look at the zone yet: Spotify Connect plays on its own device and needs none, and only the answer says
    // so. What needs one is refused where it starts: playTracks, playSourceItems)
    { const z = onBrowser(o) ? BROWSER : zoneOf(o); const a = ownAsk(o, z); if (a !== o.ask) o = { ...o, ask: a || askQueue(z, add) }; } // (the press's number: queueAsks; one from another zone stale on This browser stays so: ownAsk)
    if (!o.turn) {
      if (!isBrowser()) return withTurn(state.zone, { ...o, gen }, (o2) => discoverPlay(it, v, anchor, o2));
      o = { ...o, turn: hereTurn(), gen };
    }
    const stale = () => (replace || at === 'now') && onBrowser(o) && !lastAsked(BROWSER, o.ask);
    const rw = (replace || at === 'now') ? readWait(zoneOf(o), o.shuffle ? '' : (it.title ? itemName(it) : ''), o.turn && o.turn.signal) : null;
    try {
      const sig = (rw && rw.signal) || (o.turn && o.turn.signal);
      let plan;
      try { plan = await api('GET', `/discover/play?uri=${encodeURIComponent(it.page || it.uri)}`, undefined, sig ? { signal: sig } : {}); } catch (e) { if ((!e || e.name !== 'AbortError') && !stale() && (add || !overtaken(o.ask))) toast(e.message, 'error'); return false; }
      const pf = plan.plays_from;
      // (nor does its picker open over what a later press started; a Spotify Connect play asks by itself: spotifyPlay)
      if (!(pf && pf.mode === 'connect') && stale()) return false;
      if (pf && pf.service === 'library') {
        const tell = () => add || (!stale() && !overtaken(o.ask));
        try {
          const tracks = (await readTracks(plan.track_ids, sig, rw ? rw.read : null, true)).filter((t) => t && t.id != null);
          if (!tracks.length) {
            if (tell()) toast(plan.track_ids.length === 1 ? 'This song isn’t in the library any more' : 'None of these songs is in the library any more', 'error');
            return false;
          }
          const missing = plan.track_ids.length - tracks.length;
          const missPart = missing > 0 ? `${countOf(missing, 'songs')} no longer in the library` : '';
          const leftMsg = missPart ? `${missPart} left out` : '';
          const callOpt = add && (leftMsg || o.quiet) ? { ...o, quiet: true } : o;
          if (rw && !stale()) rw.keep();
          const ok = await playTracks(tracks, replace, at, callOpt);
          if (ok && missPart) {
            if (o.discLeft) o.discLeft.push(missPart);
            else if (!o.quiet && tell()) {
              toast(add ? `${tracks.length === 1 ? (o.how === 'next' ? 'Playing next' : 'Added to queue') : `${countOf(tracks.length, 'songs')} added`} (${leftMsg})` : leftMsg);
            }
          }
          return ok;
        } catch (e) {
          if ((!e || e.name !== 'AbortError') && tell()) toast(e.message, 'error');
          return false;
        }
      }
      if (pf && pf.mode === 'connect') {
        if (o.how === 'next' || o.how === 'end') return spotifyNoQueue(o);
        // (Spotify plays it on its own device: not waited for, so it holds no zone's turn; Select waits for it after the turn, runSel)
        const p = spotifyPlay(o.shuffle ? shuffleFrom([...plan.spotify_uris]) : plan.spotify_uris, anchor, o.ask, o.fromSelect ? o : {});
        if (o.fromSelect) o.ref.connect = p;
        return false;
      }
      // "Playing from <service>" once the songs found start in place of the queue or now: not before a
      // zone has them (nor when it refused them), not for songs found after a later press on This browser
      // (they start nothing, playSourceItems), not for YouTube a zone can't play (its menu, or the toast
      // of what was left out, says so), not for an add (it says "Added to queue" itself), and not over
      // anything said meanwhile (Deezer's once-only note that its songs are 30 s previews). When the
      // zone in use changed while they went in, it names the one that plays them, as Start radio does
      // (before, "Playing from TIDAL" with the new speaker on show, though the old one played)
      if (pf && plan.items.length) {
        const says = (replace || at === 'now') && !o.quiet && !(o.discLeft && o.discLeft.length) && !o.left && !o.leftOut && !ytLeftOut(plan.items, o); const n = toast.said;
        const to = onBrowser(o) ? BROWSER : zoneOf(o); // (where playSourceItems sends them; This browser's start, at once, never sees a change)
        if (rw && !stale()) rw.keep();
        const ok = await playSourceItems(plan.items, replace, at, o);
        if (ok && says && toast.said === n) toast(`Playing from ${pf.label}${to === state.zone ? '' : ` on ${(state.zones[to] || {}).name || 'the other device'}`}`);
        return ok;
      }
      if (stale() || (!add && overtaken(o.ask))) return false;
      const pressed = o.start && state.startAnchor === o.start ? o.start : null; const liveStart = pressed ? pressEl(pressed) : null; // (a row drawn anew: its Play as it is on screen now)
      const liveRow = anchor && !anchor.isConnected ? liveMenuAnchor(anchor) : null;
      const anchorEl = anchor && anchor.isConnected ? anchor : (liveStart || (liveRow && liveRow.isConnected ? liveRow : null));
      const options = [{ title: 'Not on your services' }, ...(plan.connect || []).map((c) => ({ label: `Connect ${SERVICE_NAMES[c] || c}`, icon: 'zone', run: () => setView('sources', { source: c }) }))];
      if (plan.preview) {
        if (rw && !stale()) rw.keep();
        options.push({ label: `Play a 30 s preview (${SERVICE_NAMES[plan.preview.service] || plan.preview.service})`, icon: 'play', run: pressFor(() => playSourceItems([{ uri: plan.preview.id.startsWith('track:') ? `${plan.preview.service}:${plan.preview.id}` : plan.preview.id, title: it.title || '', artist: it.artist || '', album: `30 s preview · ${SERVICE_NAMES[plan.preview.service] || plan.preview.service}`, duration_ms: 30000, image: it.image || null }], false, 'now'), pressed ? pressed.el : anchor) });
      }
      if (rw) rw.drop();
      if (anchorEl) showMenu(anchorEl, options);
      else toast('Not on your services: connect one in Settings › Music services', 'error');
      return false;
    } finally {
      if (rw) rw.drop();
    }
  };
  const rowWebLink = (it) => !sharedOf(it) && phoneMode() && webOnly(it);
  const trackFavMeta = (t) => (!t ? null : favMeta({ title: t.title, artist: (t.artists || []).map((a) => a.name).join(', '), image: t.album ? `/v1/library/albums/${t.album.id}/cover` : null, kind: 'track' }));
  const favMeta = (m) => {
    if (!m || !m.title) return null;
    const out = { title: m.title };
    if (m.artist) out.artist = m.artist;
    if (m.image) out.image = m.image;
    if (m.kind) out.kind = m.kind;
    const site = m.site ? siteName(m.site) : '';
    if (site) out.site = site; // ("TIDAL", as the service's own rows have it, not "tidal"; omits local "This phone")
    return out;
  };
  const bindDiscoverRows = (items, root = main) => {
    const itemUriOf = (it) => libraryItemUri(it) || (/^(?:https?|pubky):\/\//.test(it.uri || '') ? it.uri : (it.page || it.uri));
    const openRow = (row) => {
      const it = items[Number(row.dataset.ditem)]; if (!it) return;
      const shared = sharedOf(it); if (shared) return setView('shared', shared);
      if (rowWebLink(it)) return openWebOrTell(it.page || it.uri);
      setView('discover-item', { uri: itemUriOf(it), kind: it.kind });
    };
    const openMore = (b) => {
      const it = items[Number(b.dataset.dmore)]; if (!it) return;
      const colUri = itemWebUri(it, it.kind || 'song');
      const addUri = (state.favUris && ((it.uri && state.favUris.has(it.uri) && it.uri) || (it.page && state.favUris.has(it.page) && it.page))) || colUri || it.uri || it.page || null;
      const favRef = addUri ? { uri: addUri } : (it.in_library && it.in_library.id != null ? { track_id: it.in_library.id } : null);
      const isRowFav = isItemFaved(it);
      const hasColCap = can('collections') || can('owner_music');
      const canCol = hasColCap && offers('collections') && ((it.in_library && it.in_library.id != null) || !!colUri);
      const tagTarget = songTagTarget(it) || (it.in_library && it.in_library.id != null ? { track_id: it.in_library.id } : it.uri ? { uri: it.uri } : null);
      const also = (it.also_on || []).filter((v) => v.uri); const music = ['track', 'album', 'artist'].includes(it.kind);
      const sourcesList = menuSourcesOf(it, also);
      const pf = it.plays_from || null;
      const libWins = !pf ? !!it.in_library : pf.service === 'library';
      const localPhone = !!(pf && pf.service === 'library');
      const add = (how) => () => (libWins && it.in_library ? playTracks([it.in_library], false, how) : localPhone && phoneMode() ? playItemPage(it, b, { how }) : discoverPlay(it, null, b, { how }));
      const openSharedHere = sharedOf(it);
      const siteLabel = it.site ? siteName(it.site) : '';
      const itemUri = itemUriOf(it);
      showMenu(b, [
        { title: itemName(it) },
        // (the phone without a node has no /discover/play: only its own songs go into a queue from here)
        ...((libWins && it.in_library) || (localPhone && phoneMode()) || (!phoneMode() && (it.playable || also.length || music)) ? [{ label: 'Play next', icon: 'playnext', run: add('next') }, { label: 'Add to queue', icon: 'plus', run: add('end') }] : []),
        ...(openSharedHere ? [{ label: 'Open shared collection', icon: 'playlist', run: () => setView('shared', openSharedHere) }] : []),
        ...((openSharedHere ? it.kind === 'other' && !phoneMode() : !rowWebLink(it)) ? [{ label: 'Details, tags and notes', icon: 'compass', run: () => setView('discover-item', { uri: itemUri, kind: it.kind }) }] : []),
        ...(canTag() && tagTarget ? [{ label: 'Tag…', icon: 'tag', own: true, run: () => keepMenuRowFocus(b, {}, () => openTagDialog(tagTarget, itemName(it), { onDone: redrawAfterTag() })) }] : []),
        ...(it.in_library ? [{ label: 'Play from library', icon: 'play', run: () => playTracks([it.in_library], true) }, { label: 'Open album', icon: 'disc', run: () => it.in_library.album && it.in_library.album.id ? setView('album', Number(it.in_library.album.id)) : toast('No album for this song') }] : []),
        ...(canCol ? [{ label: 'Add to collection…', icon: 'playlist', run: () => keepMenuRowFocus(b, {}, () => {
          if (it.in_library && it.in_library.id != null) return pickTrackCollection(it.in_library.id, itemName(it), { uri: colUri || it.uri || it.page });
          return uriMenu(b, [colUri], itemName(it), null, colCheckOf(it));
        }) }] : []),
        ...(hasColCap && offers('bookmarks') && favRef ? [{ label: isRowFav ? 'Remove from Bookmarks' : 'Add to Bookmarks', icon: isRowFav ? 'bookmark-fill' : 'bookmark', run: () => keepMenuRowFocus(b, {}, async () => {
          try { if (await (isRowFav ? removeFavourites(removeFavRefsOf(it), true, false, favMeta(it)) : setFavourite(favRef, true, true, false, favMeta(it)))) render(); } catch (er) { toast(er.message, 'error'); }
        }) }] : []),
        ...(sourcesList.length >= 2 ? [{ label: 'Sources…', icon: 'zone', run: () => showSourcesSubmenu(() => b, it, sourcesList) }] : []),
        ...(it.playable && !(it.in_library && pf && pf.service === 'library') && (openSharedHere || !rowWebLink(it)) ? [{ label: pf ? (pf.service === 'library' ? 'Play' : `Play on ${pf.label || SERVICE_NAMES[pf.service] || siteLabel || 'service'}`) : `Play on ${siteLabel || 'service'}`, icon: 'zone', run: () => (phoneMode() ? playItemPage(it, b) : discoverPlay(it, null, b)) }] : []),
        ...also.map((v) => ({ label: `Play on ${v.source.toUpperCase()}`, icon: 'zone', run: () => discoverPlay(it, v, b) })),
        ...(it.uri && music && pageLinks() ? [{ label: 'Copy link', icon: 'copy', run: () => copyLink(pathFor('discover-item', { uri: itemUri, kind: it.kind })) }] : []),
        ...(!openSharedHere && (webUrl(it.uri) || webUrl(it.page)) ? [{ label: `Open ${siteLabel ? 'in ' + siteLabel : 'link'}`, icon: 'external', run: () => openWeb(webUrl(it.uri) || it.page) }] : []),
      ]);
    };
    root.onclick = (e) => {
      // (a link: Tab reaches it, Ctrl+click opens Sources in a new tab; either way not the row's page too)
      const a = e.target.closest('[data-view="sources"]');
      if (a && root.contains(a)) { e.stopPropagation(); return inAppClick(() => openConnect(a))(e); }
      const pb = e.target.closest('[data-dplay]');
      if (pb && root.contains(pb)) { e.stopPropagation(); const it = items[Number(pb.dataset.dplay)]; if (!it) return; return phoneMode() ? playItemPage(it, pb) : discoverPlay(it, null, pb); }
      const mb = e.target.closest('[data-dmore]');
      if (mb && root.contains(mb)) { e.stopPropagation(); return openMore(mb); }
      const row = e.target.closest('[data-ditem]');
      if (row && root.contains(row)) openRow(row);
    };
  };
  // (action: { view, label } opens a page; { id, label } is a button the page binds itself)
  // (songs: the button depends on whether the library has songs; the box notes the count it was drawn
  // with, songsChanged)
  // A read that failed, said the same way wherever it happens: what went wrong, announced, with
  // Try again in its place. Never the page's "nothing here" words: nothing was read, so nothing is
  // known to be missing. (bound by the page's draw, renderPage, to drawing it again; `id`: a
  // caller's own handle on the button)
  const failedHtml = (e, id) => `<div class="notice warn" role="alert" data-failed>${esc((e && e.message) || String(e))} <button class="btn sm" type="button" data-retry${id ? ` id="${id}"` : ''}>Try again</button></div>`;
  const emptyState = (iconName, title, text, action, songs) => `<div class="empty"${songs ? ` data-songs="${hasSongs()}"` : ''}>${icon(iconName)}<h3>${esc(title)}</h3><p>${esc(text)}</p>${action ? `<button class="btn primary" type="button" ${action.id ? `id="${action.id}"` : `data-empty-action="${action.view}"`}>${esc(action.label)}</button>` : ''}</div>`;
  // An empty library's Songs, Albums and Artists: the owner's way in is Add music (folders, shares
  // and drives are on Your library › Node library now; the old "in Settings (Library folders)" led
  // nowhere), a listener can't add to the node's library, so it just says where the music comes from
  // (Artists is empty only with no songs at all: songs without an artist tag are its "Unknown
  // artist" row, GET /library/artists)
  // Nothing hearted yet: Songs, where the hearts are (an empty library: the owner's Add music; a
  // listener has nowhere to go yet)
  // What the empty Bookmarks page says: how to heart something; a listener on a node with no
  // songs yet is told first that there is nothing to heart until the owner adds music. Where they
  // are kept only when they are on a homeserver: the listener's own, or the owner's signed in with
  // Pubky (before, everyone not on one was told "Signed in with Pubky, your bookmarks are also kept
  // in your own Pubky storage", also when not signed in; Settings says how to sign in)
  const favHowTo = (hs) => {
    const noSongs = !!(state.info && state.info.library) && !(state.info.library.tracks > 0);
    // (not while the homeserver no longer lets the node in, nor while the owner must log in again)
    const kept = hs ? !hs.lost : !isListener() && !!state.pubkyUser && !(state.pubkyStatus && state.pubkyStatus.needs_resign);
    if (noSongs && !isOwner()) return `Once the node’s owner adds music, press the bookmark on a song, album or artist to keep it here${kept ? ', on your own homeserver' : ''}.`;
    return `Press the bookmark on a song, album or artist to keep it here${kept ? ', on your own homeserver' : ''}.`;
  };
  // (phone mode: Search music, where it finds songs. Its /v1/info doesn't count the phone's songs and
  // it has no Add music, which sent a tap to Home; the button presses Search as the tabs do, searchTab)
  const favWayOn = () => (phoneMode() ? (offers('search') ? { view: 'search', label: 'Search music' } : undefined) : hasSongs() ? { view: 'tracks', label: 'Open Songs' } : isOwner() ? { view: 'add-music', label: 'Add music' } : undefined);
  // Songs' and Albums' heads carry the owner's Add music; on a page whose empty state has the same
  // button (no music at all) the head leaves it out (one Add music on the page). Albums with songs but
  // no album tags keeps it: its empty state offers Open Songs
  const headAddMusic = (n) => (phoneMode() ? '' : isOwner() && n ? `<button class="btn iconic" data-addmusic aria-label="Add music">${icon('plus')}<span class="btn-label">Add music</span></button>` : '');
  const noMusicYet = (what) => (phoneMode() ? [`${what} show up here once you add songs to this phone${offers('add-songs') ? ' with Add songs' : ''}.`] : isOwner() ? ['Add the folder with your music, or upload files from this device.', { view: 'add-music', label: 'Add music' }] : [`${what} show up here once the node’s owner adds music.`]);
  const LAYOUTS = [['auto', 'Automatic', 'Phone under 600 px wide, desktop from there (tablets too)'], ['phone', 'Phone', 'Tabs and a mini player, at any width'], ['desktop', 'Desktop', 'The sidebar and the full player bar, also in windows from 480 px']];
  const layoutGroup = (group, row) => group('Layout', row('Arrangement', 'Kept on this device.', `<div class="chips layoutswitch" role="radiogroup" aria-label="Layout">${LAYOUTS.map(([v, l, d]) => `<button class="chip scope ${layoutPref() === v ? 'on' : ''}" role="radio" aria-checked="${layoutPref() === v}" data-layout-pick="${v}" title="${d}">${l}</button>`).join('')}</div>`)
    + row('Dense lists', 'More songs and covers on a tablet or computer screen.', `<input type="checkbox" class="switch" role="switch" id="densepick" ${densePref() ? 'checked' : ''} aria-label="Dense lists">`));
  const colourGroup = (group, row) => group('Colour', row('Colour from where it plays', 'The player takes a tint from the service: TIDAL, Qobuz, Spotify…; your own files keep ours.', `<input type="checkbox" class="switch" role="switch" data-colour-pick="pm.srcColour" ${colourOn('pm.srcColour') ? 'checked' : ''} aria-label="Colour from where it plays">`)
    + row('Colour from the cover', 'Now playing takes a soft gradient from the album art.', `<input type="checkbox" class="switch" role="switch" data-colour-pick="pm.artColour" ${colourOn('pm.artColour') ? 'checked' : ''} aria-label="Colour from the cover">`));
  const bindLayoutPick = () => {
    $$('[data-colour-pick]', main).forEach((c) => c.onchange = () => {
      try { if (c.checked) localStorage.removeItem(c.dataset.colourPick); else localStorage.setItem(c.dataset.colourPick, 'off'); } catch { /* no storage */ }
      const z = currentZone(); lastSrc = undefined; setSourceColour(z && z.now_playing); setArtTint();
    });
    $$('[data-layout-pick]', main).forEach((b) => b.onclick = () => {
      try { if (b.dataset.layoutPick === 'auto') localStorage.removeItem('pm.layout'); else localStorage.setItem('pm.layout', b.dataset.layoutPick); } catch { /* no storage */ }
      $$('[data-layout-pick]', main).forEach((x) => { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-checked', String(on)); });
      applyShell();
    });
    const dp = $('#densepick', main);
    if (dp) dp.onchange = () => { try { if (dp.checked) localStorage.setItem('pm.dense', '1'); else localStorage.removeItem('pm.dense'); } catch { /* no storage */ } applyShell(); };
  };
  // The library's sections as a row of chips above the page title. The first opens Your library
  // (its own tabs: My music, Node library, Import), so it is named as that page: "My music" here too
  // showed the same word chosen twice, one row above the other.
  const LIB_TOP = [['library', 'Your library'], ['albums', 'Albums'], ['artists', 'Artists'], ['tracks', 'Songs'], ['favourites', 'Bookmarks'], ['genres', 'Genres'], ['radio', 'Radio'], ['podcasts', 'Podcasts'], ['downloads', 'Downloads']];
  const libNav = () => {
    if (isOffline() || !LIB_TOP.some(([k]) => k === state.view)) return '';
    const off = new Set((state.sources || []).filter((x) => x.enabled === false).map((x) => x.id));
    const items = LIB_TOP.filter(([k]) => {
      if (isListener() && LISTENER_VIEWS_OFF.has(k)) return false;
      if (off.has(k)) return false;
      if (phoneMode()) {
        if (k === 'library' || k === 'radio') return false;
        if (k === 'downloads') return offers('songs');
        return phoneView(k);
      }
      if (k === 'downloads') return appDl() || isOffline();
      return true;
    });
    return `<nav class="libnav chips" aria-label="Library">${items.map(([k, l]) => `<button class="chip ${k === state.view ? 'on' : ''}" data-libnav="${k}" ${k === state.view ? 'aria-current="page"' : ''}>${k === 'downloads' && phoneMode() ? 'My songs' : l}</button>`).join('')}</nav>`;
  };
  // A count of 0 is not shown: the page's empty state says there is nothing ("Genres 0" above
  // "No genres yet" said it twice). A text count ("0 of 12", a zone's name) is shown as it is.
  const countPartsHtml = (count) => esc(fmtCount(count)).split(' · ').map((p) => `<span class="count-part">${p}</span>`).join(' · ');
  const pageHead = (title, count, actions = '') => libNav() + `<div class="page-head"><h2>${esc(title)}${count != null && count !== 0 ? `<span class="count">${countPartsHtml(count)}</span>` : ''}</h2><div class="actions">${actions}</div></div>`;
  // One way back (08-item-page.md): history, labelled with the previous page; on a deep link the page's section.
  const backBtn = (view, label) => `<button class="back" data-back="${view}">${icon('back')} <span class="back-l">${esc((navDepth > 0 && history.state && history.state.backLabel) || label)}</span></button>`;
  // A name cut with … shows whole on hover, measured then (the window may have changed); a name that fits has no tooltip.
  // Back's name, and the item page's own name at the end of its breadcrumb (cut at 32ch).
  document.addEventListener('pointerover', (e) => { const b = e.target.closest && e.target.closest('.back, .crumbs li[aria-current]'); const l = b && (b.matches('.back') ? b.querySelector('.back-l') : b); if (!l) return; if (l.scrollWidth > l.clientWidth) b.title = l.textContent; else b.removeAttribute('title'); });
  const loading = () => { if (state.placeHold) state.placeHold(); main.innerHTML = libNav() + `<div class="skeleton" style="height:28px;width:220px"></div><div class="sk-grid">${'<div class="skeleton"></div>'.repeat(8)}</div>`; };
  // A page drawn again where it stands (its songs still coming, a heart, other sources found) stays
  // on screen until it is drawn anew: no skeleton, so it doesn't jump to the top, and the control
  // that had focus has it again. Opening a page (a link, Back) or Retry draws it from the start.
  // state.drawnPage: the page on screen, set when it is drawn; setView clears it.
  const redrawing = (key) => state.drawnPage === key;
  // Before the page's HTML is replaced: where it is scrolled and what had focus in it (its id, else
  // its data attributes and address and its place among its likes). The returned call puts both
  // back on the new HTML; focus only when nothing else took it meanwhile. The place is read
  // before an earlier hold ends: its spacer going would cut a place at the foot short.
  // Wholly within the page's own scrolling part, not under its sticky head (its scroll padding)
  const inSight = (el) => {
    const r = el.getBoundingClientRect(); const m = main.getBoundingClientRect(); const cs = getComputedStyle(main);
    return r.top >= m.top + (parseFloat(cs.scrollPaddingTop) || 0) - 1 && r.bottom <= m.bottom - (parseFloat(cs.scrollPaddingBottom) || 0) + 1;
  };
  // `own`: the page's own draw puts the focus back (a collection's song control: on that song, not
  // its place in the list, plFocusIn); here only the scroll and the height are kept
  const keepPlace = (own) => {
    const a = document.activeElement; const top = main.scrollTop; const tall = main.scrollHeight;
    // (focus an earlier hold still waits to put back, its part not drawn yet, is wanted here too)
    const was = state.placeHold && state.placeHold.wants ? state.placeHold.wants() : null;
    // (a page drawn again while its hold is on holds on from when that hold began: 6 s after each
    // redraw, so a part slower than the next ask still comes back to the place, but 20 s at most
    // in all, so a page that keeps asking (every 3-4 s while a service reads) doesn't hold on)
    const began = state.placeHold && state.placeHold.began;
    if (state.placeHold) state.placeHold();
    const at = (s) => { try { return $$(s, main); } catch { return []; } };
    let inside = !own && !!a && a !== main && main.contains(a); let sel = ''; let i = -1; let alt = null;
    // (a heading that has the focus only because the page was opened (focusPage: data-navfocus, a
    // tabindex until it is left) is the same place on the new page: found without that mark, and
    // made focusable the same way there)
    let nav = inside && a.hasAttribute('data-navfocus');
    if (inside) {
      // Looked for within its part (the nearest box with an id), so a tile in Similar isn't taken
      // for the same tile in a release section
      const box = a.id ? null : a.parentElement && a.parentElement.closest('[id]');
      const within = box && box !== main && main.contains(box) ? `#${CSS.escape(box.id)} ` : '';
      // (an empty state's button is the same place when the new one names another way in: Add
      // music became Open Songs once the first songs came)
      sel = a.matches('.empty > .btn') ? '.empty > .btn' : a.id ? `#${CSS.escape(a.id)}` : within + a.tagName.toLowerCase() + [...a.attributes].filter((x) => (x.name.startsWith('data-') && x.name !== 'data-uri' && x.name !== 'data-navfocus') || x.name === 'href').map((x) => `[${x.name}="${CSS.escape(x.value)}"]`).join('');
      i = at(sel).indexOf(a);
      // A row that names its song (data-uri; Favourites' other services) is found by that song, so
      // a favourite gone or added above it doesn't move the focus onto another one. When that song
      // itself went, the one now in its place takes it, or the last one when it was the last
      // (a library song's row names it by its number, data-tid; a song row by data-tid or data-suri)
      const row = a.id ? null : a.closest('[data-uri], .track[data-tid], .srow[data-tid], .srow[data-suri]');
      const key = !row ? null : row.hasAttribute('data-uri') ? 'data-uri' : row.hasAttribute('data-tid') ? 'data-tid' : 'data-suri';
      const byUri = key === 'data-uri';
      if (row && main.contains(row) && (key !== 'data-tid' || /^\d+$/.test(row.dataset.tid))) {
        const rbox = row.parentElement && row.parentElement.closest('[id]');
        const rin = rbox && rbox !== main && main.contains(rbox) ? `#${CSS.escape(rbox.id)} ` : '';
        // (within the row: its kind of control, not its place in the list: data-dplay, not data-dplay="2";
        // a library song's buttons are told apart by what they do, data-act)
        const part = row === a ? '' : ' ' + a.tagName.toLowerCase() + [...a.attributes].filter((x) => x.name.startsWith('data-') || (x.name === 'href' && (byUri || !a.dataset.act))).map((x) => (x.name === 'href' || (!byUri && x.name === 'data-act') ? `[${x.name}="${CSS.escape(x.value)}"]` : `[${x.name}]`)).join('');
        alt = { sel, i, last: `${rin}[${key}]${part}` }; sel = `${rin}[${key}="${CSS.escape(row.getAttribute(key))}"]${part}`; i = at(sel).indexOf(a);
        // (a library song still listed whose control went, its Match once it is matched: its name takes
        // the focus, not the next song's Match. A tick box is only drawn a moment later)
        if (!byUri && !a.closest('.selbox')) alt.name = `${rin}[${key}="${CSS.escape(row.getAttribute(key))}"] ${row.matches('.srow') ? '[data-ssong]' : '[data-act="song"]'}`;
        // (wholly in sight before: still in sight after, when the song moved far down or up the list;
        // one half off the edge stays where it is)
        alt.seen = inSight(a);
      }
    } else if (was && (!a || a === document.body || a === main)) { ({ sel, i, alt, nav } = was); inside = true; }
    return () => {
      if (state.placeHold) state.placeHold(); // (one hold at a time: a redraw within this one kept its own)
      // The parts drawn after the page (Similar, concerts, comments) come back a moment later: until
      // they do (6 s at most, 20 s across redraws; opening a page ends it) the page keeps its
      // height below, so a place down there isn't cut short, and focus that was in one of them goes
      // back when it is drawn
      let extra = 0;
      const fit = () => { extra = Math.max(0, tall - (main.scrollHeight - extra)); if (extra) { main.style.setProperty('--hold', `${extra}px`); main.dataset.hold = ''; } else { main.style.removeProperty('--hold'); delete main.dataset.hold; } return extra; };
      // Done once focus is back, or something else took it meanwhile. (A clickable row drawn just
      // now isn't keyboard-reachable until the next frame: it is made so here, or focus() wouldn't
      // take and the focus would fall to the page: Artists, Favourites' other services.)
      const refocus = () => {
        const now = document.activeElement; if (now && now !== document.body && now !== main) return true;
        const b = at(sel)[i] || (alt && ((alt.name && at(alt.name)[0]) || at(alt.sel)[alt.i] || at(alt.last).pop())); if (!b || b.disabled) return false;
        if (b.matches(UNTAGGED)) keyable(b);
        // (Select drawn unseen on a list of one row (selone, enableSelect) while the keyboard was on
        // it, as after a selection carried into that list ended: it shows again, with the focus; unseen
        // again when the focus doesn't take, its list held while a Remove runs)
        const one = b.matches('.selstart.selone'); if (one) b.classList.remove('selone');
        const mark = nav && !b.hasAttribute('tabindex');
        if (mark) { b.setAttribute('tabindex', '-1'); b.dataset.navfocus = ''; }
        b.focus({ preventScroll: true });
        if (document.activeElement !== b) { if (one) b.classList.add('selone'); if (mark) { b.removeAttribute('tabindex'); delete b.dataset.navfocus; } return false; }
        if (mark) b.addEventListener('blur', () => { if (b.dataset.navfocus != null) { b.removeAttribute('tabindex'); delete b.dataset.navfocus; } }, { once: true });
        if (alt && alt.seen && !inSight(b)) b.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        return true;
      };
      let held = fit();
      if (main.scrollTop !== top) { try { main.scrollTo({ top, behavior: 'instant' }); } catch { main.scrollTop = top; } }
      let want = inside && !refocus();
      if (held || want) {
        // (a click or key of theirs meanwhile is where they are now: focus isn't taken back)
        const mine = () => { want = false; };
        const acts = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
        acts.forEach((e) => document.addEventListener(e, mine, { capture: true, passive: true }));
        const mo = new MutationObserver(() => {
          if (held) {
            // (a part that shrank first can have cut the place short: back to it, unless they scrolled up)
            const cut = main.scrollTop < top && main.scrollTop >= main.scrollHeight - main.clientHeight - 1;
            held = fit(); if (cut) { try { main.scrollTo({ top, behavior: 'instant' }); } catch { main.scrollTop = top; } }
          }
          if (want) want = !refocus();
          if (!held && !want) state.placeHold();
        });
        mo.observe(main, { childList: true, subtree: true });
        const since = began || Date.now();
        const t = setTimeout(() => state.placeHold(), Math.max(0, Math.min(Date.now() + 6000, since + 20000) - Date.now()));
        state.placeHold = () => { mo.disconnect(); clearTimeout(t); acts.forEach((e) => document.removeEventListener(e, mine, true)); main.style.removeProperty('--hold'); delete main.dataset.hold; state.placeHold = null; };
        state.placeHold.wants = () => (want ? { sel, i, alt, nav } : null); state.placeHold.began = since;
      }
    };
  };
  // Albums and Artists drawn again where they stand (the library changed: a scan, an identify run,
  // an edit) keep the page on screen until the new one is drawn: what is typed in the filter (read
  // as it is when replaced, so typing meanwhile counts) and its caret, the scroll and the focus.
  // A chosen A–Z letter is chosen again. `n`: how many rows were drawn, drawn at once again (the
  // first part only) so the place is there; the list's own height holds it, so no spacer stays
  // below (keepPlace's hold) when it got shorter. `none`: the no-match line as it was, so it isn't
  // said again when nothing changed. Opening the page, a sort, a chip or Favourites draws it from
  // the start (renderSortedList keeps the filter).
  const keepList = (key, again, rows) => {
    if (!again || !redrawing(key)) return null;
    const old = $('#filter', main); const letter = $('[data-az].on', main)?.dataset.az;
    const kept = { n: $$(rows, main).length, none: $('.filter-none', main)?.textContent || '' }; const place = keepPlace();
    kept.done = () => {
      const f = $('#filter', main);
      // (a filter that is off, nothing to filter just now, keeps its text for when it is on again)
      if (old && old.value && f) { f.value = old.value; if (!f.disabled) f.oninput?.(); }
      const az = letter && $$('[data-az]', main).find((b) => b.dataset.az === letter); if (az && !az.disabled) az.click();
      place(); if (state.placeHold) state.placeHold(); kept.n = 0;
      if (old && f && f.value && document.activeElement === f) { try { f.setSelectionRange(old.selectionStart, old.selectionEnd, old.selectionDirection || 'none'); } catch { /* no caret */ } }
    };
    return kept;
  };

  // Each draw of Albums, Artists and a genre is numbered: one that answers after a newer one was drawn (two
  // library changes, or a change and a sort, answered out of order) is dropped before it changes
  // anything, an error of its own too, so the newer list stays. (Only once drawn: changes coming
  // faster than a list loads still draw each answer, the page is never left on its placeholder.)
  const pageGen = { albums: 0, artists: 0, genre: 0 }; const pageShown = { albums: 0, artists: 0, genre: 0 };
  const listStale = (v, mine) => state.view !== v || mine < pageShown[v];
  // Each draw of a playlist is numbered as well: only the latest draw of the playlist at the address
  // draws anything, its error too. An older draw that answers late (a library change redrew it, or
  // another playlist was opened while it waited) would show a list the server no longer has, and
  // every Remove on that page goes by a song's place in the list.
  let plGen = 0;
  // The latest favourites load, so a page that lists favourites can wait for it on a cold start
  let favLoad = null; let favRedraw = null;
  // Songs: each draw's number and the newest one shown (an older draw's answer is not put in over
  // a newer one's), and the read under way while the page is drawn again where it stands
  let songsDraw = 0; let songsShown = 0; let songsReading = null;
  // Genres' publish switch: its saves on their way, the newest change (its number and value), whether
  // one failed and the last value the node accepted (the saves are answered in the order sent: api()
  // keeps one line per path). Kept across draws of the page, so the switch on screen is set only
  // once the last save is in, from the newest change; tagsRead numbers the reads of Your Pubky tags
  // (a page draw's and those after a save), so only the newest one draws the chips. open: from a
  // change until the switch is set (idle settles then: a switch drawn meanwhile is busy until it does);
  // shown: the value it was set to then
  const genreSaves = { saving: 0, seq: 0, wanted: false, failed: false, accepted: false, tagsRead: 0, latestTags: null, tagsError: null, open: false, shown: false, idle: null, settle: () => {} };
  // Only the latest load's answer counts: on a cold start a slow first answer that lands after a
  // heart was pressed would otherwise put back the list without that bookmark. An older load
  // waits for the latest and answers with it.
  const favMetaCache = new Map();
  const favEntryUrisCache = new Map();
  const favAlbumMbids = new Map();
  const favArtistMbids = new Map();
  const favRefKey = (ref) => (!ref ? '' : ref.track_id != null ? `track:${ref.track_id}` : ref.album_id != null ? `album:${ref.album_id}` : ref.artist_id != null ? `artist:${ref.artist_id}` : ref.uri ? String(ref.uri) : '');
  const trackFavRefs = (t, fallbackTid = null) => {
    const tid = t && t.id != null ? t.id : fallbackTid;
    const uris = t && Array.isArray(t.entry_uris) && t.entry_uris.length
      ? t.entry_uris
      : (tid != null ? favEntryUrisCache.get(`track:${tid}`) : null);
    if (!Array.isArray(uris) || !uris.length) return null;
    if (uris.length === 1 && tid != null && uris[0] === `track:${tid}`) return null;
    return uris.map((u) => (/^track:(\d+)$/.test(u) ? { track_id: Number(u.slice(6)) } : { uri: u }));
  };
  const rememberFavMeta = (ref, meta) => { const k = favRefKey(ref); if (k && meta && meta.title) favMetaCache.set(k, meta); };
  const cacheFavouritesMeta = (f) => {
    if (!f) return;
    favEntryUrisCache.clear();
    favAlbumMbids.clear();
    favArtistMbids.clear();
    state.favAlbumIds = new Set((f.albums || []).filter((a) => a && a.id != null).map((a) => Number(a.id)).filter(Number.isFinite));
    state.favArtistIds = new Set((f.artists || []).filter((a) => a && a.id != null).map((a) => Number(a.id)).filter(Number.isFinite));
    if (f.groups && typeof f.groups === 'object') {
      for (const [k, uris] of Object.entries(f.groups)) {
        if (/^track:\d+$/.test(k) && Array.isArray(uris) && uris.length > 0) favEntryUrisCache.set(k, uris);
      }
    }
    for (const t of (f.tracks || [])) {
      if (t && t.id != null) {
        rememberFavMeta({ track_id: t.id }, trackFavMeta(t));
        const grp = (f.groups && Array.isArray(f.groups[`track:${t.id}`]) && f.groups[`track:${t.id}`]) || (Array.isArray(t.entry_uris) ? t.entry_uris : null);
        if (grp && grp.length > 1) favEntryUrisCache.set(`track:${t.id}`, grp);
      }
    }
    for (const a of (f.albums || [])) {
      if (a && a.id != null) {
        if (a.release_mbid) favAlbumMbids.set(Number(a.id), a.release_mbid);
        rememberFavMeta({ album_id: a.id }, favMeta({ title: a.title, artist: a.album_artist || '', image: `/v1/library/albums/${a.id}/cover`, kind: 'album' }));
      }
    }
    for (const ar of (f.artists || [])) {
      if (ar && ar.id != null) {
        if (ar.mbid) favArtistMbids.set(Number(ar.id), ar.mbid);
        rememberFavMeta({ artist_id: ar.id }, favMeta({ title: ar.name, kind: 'artist' }));
      }
    }
  };
  const loadFavourites = (opts = {}) => {
    const sig = opts && opts.signal;
    const p = favLoad = api('GET', '/favourites?merge=1', undefined, sig ? { signal: sig } : undefined).then((f) => {
      if (p !== favLoad) return favLoad;
      cacheFavouritesMeta(f);
      state.favUris = new Set(f.uris || []); paintHearts(); return f;
    }, (e) => { if (p !== favLoad && !(sig && sig.aborted)) return favLoad; throw e; });
    // (`error`: the latest answer was a failure, so a page can say so instead of "none")
    p.then(() => { p.done = true; }, (e) => { p.done = true; p.error = e; });
    return p;
  };
  const refreshFavouritesQuiet = () => {
    const ac = new AbortController();
    let timer = 0;
    const load = loadFavourites({ signal: ac.signal }).catch(() => {});
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => { ac.abort(); resolve(); }, 1500);
    });
    return Promise.race([load, deadline]).finally(() => {
      if (timer) clearTimeout(timer);
      timer = 0;
    });
  };
  const ensureFavourites = () => {
    if (favLoad && !favLoad.done) return favLoad.catch(() => {});
    if (!favLoad || favLoad.error) return loadFavourites().catch(() => {});
    return null;
  };
  // The song hearts on screen (song rows, Library › Songs rows, Now Playing) painted again from the
  // favourites just in, and only the hearts, so nothing moves under you: a song saved from one row
  // turns over in its other rows and in Now Playing, and bookmarks that arrive after the page (a
  // cold start) fill them in. (A page's own hearts, album and artist ones, are drawn with the page.)
  const heartSong = new WeakMap();
  let sourceHeartPaint = () => {};
  const paintHearts = () => {
    $$('[data-sfav]').forEach((b) => { const t = heartSong.get(b); if (t) setHeart(b, songFav(t), t.title); });
    $$('.track [data-act="fav"]').forEach((b) => { const list = b.closest('[data-list]'); const t = (rowLists[list ? list.dataset.list : 'tr'] || [])[Number(b.closest('.track').dataset.i)]; if (t) setHeart(b, isFav(t), t.title); });
    npHeartPaint();
    sourceHeartPaint();
  };
  // No favourites here any more (the homeserver disconnected): a load still on its way is no longer
  // the latest, so it can't put them back
  const clearFavourites = () => {
    const p = favLoad = Promise.resolve({ uris: [], albums: [], tracks: [], artists: [], other: [] }); p.done = true;
    favMetaCache.clear();
    favEntryUrisCache.clear();
    favAlbumMbids.clear();
    favArtistMbids.clear();
    if (state.savedCanonOf) state.savedCanonOf.clear();
    state.favUris = new Set(); state.favAlbumIds = new Set(); state.favArtistIds = new Set(); state.favOtherItems = null; paintHearts();
  };
  const putFavourite = async (ref, meta, opts = {}) => {
    const base = opts && opts.verbatim && ref && ref.uri ? { ...ref, verbatim: true } : ref;
    const body = phoneMode() && meta && meta.title ? { ...base, ...meta } : base;
    const r = await api('PUT', '/favourites', body);
    if (ref && ref.uri && r && r.uri && r.uri !== ref.uri) {
      if (!state.savedCanonOf) state.savedCanonOf = new Map();
      state.savedCanonOf.set(ref.uri, r.uri);
    }
    return r;
  };
  const favRefIn = (ref, f) => {
    if (!ref || !f) return false;
    const uris = new Set(f.uris || []);
    if (ref.track_id != null) return uris.has(`track:${ref.track_id}`) || (f.tracks || []).some((t) => t && Number(t.id) === Number(ref.track_id));
    if (ref.album_id != null) return uris.has(`album:${ref.album_id}`) || (f.albums || []).some((a) => a && Number(a.id) === Number(ref.album_id));
    if (ref.artist_id != null) return uris.has(`artist:${ref.artist_id}`) || (f.artists || []).some((a) => a && Number(a.id) === Number(ref.artist_id));
    if (ref.uri) {
      const u = String(ref.uri);
      if (uris.has(u) || (f.other || []).includes(u) || (f.posts || []).includes(u)) return true;
      if ((f.tracks || []).some((t) => {
        if (!t) return false;
        const c = Array.isArray(t.canonical) ? t.canonical[0] : t.canonical;
        const url = t.canonical_uri || (c && typeof c === 'object' ? canonicalUrl(c) : null);
        return url === u;
      })) return true;
      if (f.groups && Object.values(f.groups).some((arr) => Array.isArray(arr) && arr.includes(u))) return true;
    }
    return false;
  };
  const focusAfterBookmarkUndo = (items, opts) => {
    if (signedOut() || accountForgotten || !lostFocus()) return;
    const pick = (q) => {
      const el = $$(q, document).find((x) => x.getClientRects().length > 0 && !x.closest('[hidden]') && getComputedStyle(x).visibility !== 'hidden');
      if (el) { if (el.matches(UNTAGGED)) keyable(el); el.focus({ preventScroll: true }); return true; }
      return false;
    };
    if (state.view === 'favourites') {
      if (opts && opts.cardAlbumId != null && pick(`#main #favalbums [data-album="${CSS.escape(String(opts.cardAlbumId))}"]`)) return;
      if (opts && opts.cardArtistId != null && pick(`#main #favartists [data-artist="${CSS.escape(String(opts.cardArtistId))}"]`)) return;
      for (const it of items) {
        if (it.tid != null && (pick(`#main #favsongs .track[data-tid="${CSS.escape(String(it.tid))}"] [data-act="more"]`) || pick(`#main #favsongs .track[data-tid="${CSS.escape(String(it.tid))}"] [data-act="fav"]`))) return;
        for (const r of (it.refs || [])) {
          if (r.track_id != null && (pick(`#main #favsongs .track[data-tid="${CSS.escape(String(r.track_id))}"] [data-act="more"]`) || pick(`#main #favsongs .track[data-tid="${CSS.escape(String(r.track_id))}"] [data-act="fav"]`))) return;
          if (r.album_id != null && pick(`#main #favalbums [data-album="${CSS.escape(String(r.album_id))}"]`)) return;
          if (r.artist_id != null && pick(`#main #favartists [data-artist="${CSS.escape(String(r.artist_id))}"]`)) return;
          if (r.uri) {
            const row = $$('#favother [data-ditem]', main).find((el) => el.dataset.uri === r.uri || (Array.isArray(state.favOtherItems?.[Number(el.dataset.ditem)]?.entry_uris) && state.favOtherItems[Number(el.dataset.ditem)].entry_uris.includes(r.uri)));
            const btn = row && ($('[data-dmore]', row) || $('[data-dplay]', row));
            if (btn && btn.getClientRects().length > 0) { btn.focus({ preventScroll: true }); return; }
          }
        }
      }
      if (pick('#main #favsongs [data-selstart]:not(.selone)') || pick('#main #favsongs [data-act="more"]') || pick('#main #favother [data-dmore]') || pick('#main #favartists [data-artist]') || pick('#main #favalbums [data-album]')) return;
    }
    const np = $('#nowplaying');
    if (np && !np.hidden && pick('#nowplaying #npfav')) return;
    if (state.view === 'item' && opts && opts.openerId === 'ifav' && pick('#main #ifav')) return;
    if (state.view === 'source-item' && opts && opts.openerId === 'aheart' && pick('#main #aheart')) return;
    if (opts && opts.opener && opts.opener.isConnected && !opts.opener.disabled && shown(opts.opener)) { opts.opener.focus({ preventScroll: true }); return; }
    if (state.view === 'albums') {
      const aid = opts && opts.cardAlbumId != null ? opts.cardAlbumId : items.flatMap((it) => it.refs || []).find((r) => r.album_id != null)?.album_id;
      if (aid != null && pick(`#main #albumgrid [data-album="${CSS.escape(String(aid))}"]`)) return;
    }
    if (state.view === 'artists') {
      const arid = opts && opts.cardArtistId != null ? opts.cardArtistId : items.flatMap((it) => it.refs || []).find((r) => r.artist_id != null)?.artist_id;
      if (arid != null && pick(`#main #artistlist [data-artist="${CSS.escape(String(arid))}"]`)) return;
    }
    for (const it of items) {
      const tid = it.tid ?? (it.refs || []).find((r) => r.track_id != null)?.track_id;
      if (tid != null && (pick(`#main [data-tid="${CSS.escape(String(tid))}"] [data-sfav]`) || pick(`#main [data-tid="${CSS.escape(String(tid))}"] [data-act="fav"]`) || pick(`#main [data-tid="${CSS.escape(String(tid))}"] [data-smore]`) || pick(`#main [data-tid="${CSS.escape(String(tid))}"] [data-act="more"]`))) return;
      for (const r of (it.refs || [])) {
        if (r.uri && (pick(`#main [data-suri="${CSS.escape(r.uri)}"] [data-sfav]`) || pick(`#main [data-suri="${CSS.escape(r.uri)}"] [data-smore]`))) return;
      }
    }
    if (state.view === 'item' && pick('#main #ifav')) return;
    if (state.view === 'source-item' && pick('#main #aheart')) return;
    focusPage();
  };
  const isRetryableFavErr = (e) => !e || !e.status || e.status >= 500 || e.status === 429 || e.status === 408;
  const restoreBookmarks = async (undoItems, opts = {}, again = true) => {
    if (!undoItems || !undoItems.length || signedOut() || accountForgotten) return false;
    const shouldRefreshFavView = () => ['favourites', 'item', 'smart', 'tag'].includes(state.view) || (state.view === 'albums' && listPref('albums').fav);
    const kbUndo = keyedLast && focusLeft();
    const act = watchAct(kbUndo);
    try {
      let live;
      try {
        live = await api('GET', '/favourites?merge=1');
      } catch (e) {
        if (again && e.status === 409 && e.body && e.body.needs_connect) {
          if (await homeserverDialog(!!e.body.lost)) return restoreBookmarks(undoItems, opts, false);
          return false;
        }
        if (isRetryableFavErr(e)) {
          const rb = toast(`Couldn’t put back in Bookmarks: ${e.message || 'node unreachable'}`, 'error', {
            label: 'Try again',
            run: () => restoreBookmarks(undoItems, opts, true),
          });
          if (kbUndo && !act.acted()) focusUndo(rb);
          return false;
        }
        toast((e && e.message) || 'Could not update Bookmarks', 'error');
        return false;
      }

      const restoredItems = [];
      const alreadyNames = [];
      const failed = [];
      let pending = false;

      for (let idx = 0; idx < undoItems.length; idx++) {
        const item = undoItems[idx];
        const refs = (item && item.refs) || [];
        const missing = refs.filter((r) => !favRefIn(r, live));
        if (!missing.length) {
          alreadyNames.push((item && item.name) || '');
          continue;
        }
        let itemRestored = 0;
        let itemFailed = null;
        for (let rIdx = 0; rIdx < missing.length; rIdx++) {
          const ref = missing[rIdx];
          const useMeta = (item && item.meta) || favMetaCache.get(favRefKey(ref)) || null;
          try {
            const r = await putFavourite(ref, useMeta, { verbatim: true });
            itemRestored++;
            if (r && r.pending) pending = true;
          } catch (e) {
            if (again && e.status === 409 && e.body && e.body.needs_connect && !restoredItems.length && !failed.length && itemRestored === 0) {
              if (await homeserverDialog(!!e.body.lost)) return restoreBookmarks(undoItems.slice(idx), opts, false);
              return false;
            }
            if (isRetryableFavErr(e)) {
              const remaining = itemRestored === 0
                ? undoItems.slice(idx)
                : [{ ...item, refs: missing.slice(rIdx) }, ...undoItems.slice(idx + 1)];
              if (restoredItems.length || itemRestored > 0) {
                await loadFavourites().catch(() => {});
                if (shouldRefreshFavView() && !signedOut() && !accountForgotten) await render();
              }
              const who = item && item.name ? `“${item.name}” ` : '';
              const rb = toast(`Couldn’t put ${who}back in Bookmarks: ${e.message || 'node unreachable'}`, 'error', {
                label: 'Try again',
                run: () => restoreBookmarks(remaining, opts, true),
              });
              if (kbUndo && !act.acted()) focusUndo(rb);
              return false;
            }
            itemFailed = itemFailed || (e && e.message) || 'couldn’t be added';
          }
        }
        if (itemRestored > 0) restoredItems.push(item);
        if (itemFailed) failed.push({ name: (item && item.name) || '', reason: itemFailed });
      }

      if (restoredItems.length || alreadyNames.length) {
        await loadFavourites().catch(() => {});
        if (shouldRefreshFavView() && !signedOut() && !accountForgotten) {
          await render();
          if (state.view === 'favourites' && state.favOther && undoItems.some((it) => (it.refs || []).some((r) => r.uri && !/^track:\d+$/.test(r.uri)))) {
            await Promise.race([state.favOther.catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
          }
        }
      }

      const noun = (opts && opts.noun) || 'songs';
      const restoredCount = restoredItems.length;
      const alreadyCount = alreadyNames.length;
      const pendingNote = isOffline() ? ' (sent to your node when it is back)' : pending ? ' (on this node until your homeserver answers)' : '';
      if (failed.length && !restoredCount && !alreadyCount) {
        const who = failed.length === 1 && failed[0].name ? `“${failed[0].name}” ` : failed.length > 1 ? `${countOf(failed.length, noun)} ` : '';
        const why = failed[0].reason ? `: ${failed[0].reason}` : '';
        toast(`Couldn’t put ${who}back in Bookmarks${why}`, 'error');
      } else if (failed.length) {
        const whoFail = failed.length === 1 && failed[0].name ? `“${failed[0].name}”` : countOf(failed.length, noun);
        const why = failed[0].reason ? ` (${failed[0].reason})` : '';
        const putTxt = restoredCount ? (restoredCount === 1 && undoItems.length === 1 ? 'Put back in Bookmarks' : `Put ${countOf(restoredCount, noun)} back in Bookmarks`) : 'Already in Bookmarks';
        toast(`${putTxt}; couldn’t put ${whoFail} back${why}`, 'warn');
      } else if (alreadyCount && !restoredCount) {
        toast(alreadyCount === 1 && undoItems.length === 1 ? 'Already back in Bookmarks' : `${countOf(alreadyCount, noun)} already in Bookmarks`);
      } else if (alreadyCount) {
        const putTxt = restoredCount === 1 && restoredItems[0].name ? `“${restoredItems[0].name}”` : countOf(restoredCount, noun);
        const alrTxt = alreadyCount === 1 && alreadyNames[0] ? `“${alreadyNames[0]}”` : countOf(alreadyCount, noun);
        toast(`Put ${putTxt} back in Bookmarks (${alrTxt} already there)${pendingNote}`);
      } else if (restoredCount) {
        const msg = restoredCount === 1 && undoItems.length === 1 ? 'Put back in Bookmarks' : `Put ${countOf(restoredCount, noun)} back in Bookmarks`;
        toast(msg + pendingNote);
      }

      if (kbUndo && !act.acted()) focusAfterBookmarkUndo(restoredItems.length ? restoredItems : undoItems, opts);
      return restoredCount > 0;
    } finally {
      act.stop();
    }
  };
  const bookmarkUndoToast = (undoItems, msg, opts = {}) => {
    const ub = toast(msg, opts.kind || '', {
      label: 'Undo',
      run: () => restoreBookmarks(undoItems, opts),
    });
    if (keyedLast && !opts.deferFocus && opts.opener) focusUndo(ub);
    return ub;
  };
  // A song not identified yet is a favourite on this node only until "Which song is this?".
  // A listener's go to their own homeserver: the first one asks them to connect it.
  // True once changed; false when they chose not to connect (nothing was changed): callers
  // toggle or redraw only on true.
  const favIdsUpdate = (ref, on) => {
    if (!ref) return;
    const k = favRefKey(ref);
    if (k) { if (on) state.favUris.add(k); else state.favUris.delete(k); }
    if (!on && ref.uri) {
      for (const [tk, uris] of favEntryUrisCache.entries()) {
        if (uris.includes(ref.uri) && !uris.some((u) => state.favUris.has(u))) state.favUris.delete(tk);
      }
    }
    if (ref.album_id != null) {
      if (!state.favAlbumIds) state.favAlbumIds = new Set();
      if (on) state.favAlbumIds.add(Number(ref.album_id)); else state.favAlbumIds.delete(Number(ref.album_id));
      if (!on) {
        const al = Array.isArray(state.albums) ? state.albums.find((a) => a && Number(a.id) === Number(ref.album_id)) : null;
        const mbid = (al && al.release_mbid) || favAlbumMbids.get(Number(ref.album_id));
        if (mbid) state.favUris.delete(`https://musicbrainz.org/release/${mbid}`);
      }
    }
    if (ref.artist_id != null) {
      if (!state.favArtistIds) state.favArtistIds = new Set();
      if (on) state.favArtistIds.add(Number(ref.artist_id)); else state.favArtistIds.delete(Number(ref.artist_id));
      if (!on) {
        const ar = Array.isArray(state.artists) ? state.artists.find((a) => a && Number(a.id) === Number(ref.artist_id)) : null;
        const mbid = (ar && ar.mbid) || favArtistMbids.get(Number(ref.artist_id));
        if (mbid) state.favUris.delete(`https://musicbrainz.org/artist/${mbid}`);
      }
    }
  };
  const setFavourite = async (ref, on, again = true, quiet = false, meta = null, undoOpts = null) => {
    let note = '';
    rememberFavMeta(ref, meta);
    const opener = !on && !quiet && document.activeElement && document.activeElement !== document.body && document.activeElement.isConnected ? document.activeElement : null;
    try {
      if (on) {
        const r = await putFavourite(ref, meta); const k = ((r && r.uri) || '').split(':')[0];
        if (isOffline()) note = ' (sent to your node when it is back)';
        else if (r && r.pending) note = ' (on this node until your homeserver answers)';
        else if (k === 'track') note = ' (kept on this node until you pick which song it is: ⋯ › Which song is this?…)';
        else if (k === 'album' || k === 'artist') note = ` (kept on this node until MusicBrainz knows this ${k})`;
      } else {
        const r = await api('DELETE', '/favourites?' + new URLSearchParams(Object.entries(ref).map(([k, v]) => [k, String(v)])).toString());
        if (r && r.pending) note = ' (on this node until your homeserver answers)';
      }
    } catch (e) {
      if (!(again && e.status === 409 && e.body && e.body.needs_connect)) throw e;
      if (await homeserverDialog(!!e.body.lost)) return setFavourite(ref, on, false, quiet, meta, undoOpts);
      return false;
    }
    if (!quiet) {
      if (on) {
        favIdsUpdate(ref, true);
        await loadFavourites().catch(() => {});
        toast('Added to Bookmarks' + note);
      } else {
        favIdsUpdate(ref, false);
        paintHearts();
        await refreshFavouritesQuiet();
        const useMeta = meta || favMetaCache.get(favRefKey(ref)) || null;
        bookmarkUndoToast(
          [{ refs: [ref], meta: useMeta, name: (useMeta && useMeta.title) || '', tid: ref.track_id ?? null }],
          'Removed from Bookmarks',
          { opener, openerId: opener && opener.id ? opener.id : null, fromView: state.view, ...(undoOpts || {}) },
        );
      }
    }
    return true;
  };
  const removeFavourites = async (refs, again = true, quiet = false, meta = null, undoOpts = null) => {
    const uniq = []; const seen = new Set();
    for (const r of (refs || [])) {
      const k = favRefKey(r);
      if (!k) continue;
      if (!seen.has(k)) { seen.add(k); uniq.push(r); }
    }
    if (!uniq.length) return false;
    const faved = uniq.filter((r) => isRefFaved(r));
    const targets = faved.length ? faved : [uniq[0]];
    if (targets.length === 1) return setFavourite(targets[0], false, again, quiet, meta, undoOpts);
    for (const r of targets) rememberFavMeta(r, meta);
    const opener = !quiet && document.activeElement && document.activeElement !== document.body && document.activeElement.isConnected ? document.activeElement : null;
    let ok = 0; let failed = 0; let firstErr = null; let pending = false;
    const removed = [];
    for (const ref of targets) {
      try {
        const r = await api('DELETE', '/favourites?' + new URLSearchParams(Object.entries(ref).map(([k, v]) => [k, String(v)])).toString());
        ok++;
        removed.push(ref);
        if (r && r.pending) pending = true;
      } catch (e) {
        if (again && e.status === 409 && e.body && e.body.needs_connect && ok === 0 && failed === 0) {
          if (await homeserverDialog(!!e.body.lost)) return removeFavourites(refs, false, quiet, meta, undoOpts);
          return false;
        }
        failed++;
        if (!firstErr) firstErr = e;
      }
    }
    if (ok === 0 && firstErr) throw firstErr;
    if (!quiet) {
      for (const r of removed) favIdsUpdate(r, false);
      paintHearts();
      await refreshFavouritesQuiet();
      const useMeta = meta || targets.map((r) => favMetaCache.get(favRefKey(r))).find(Boolean) || null;
      const undoItems = [{
        refs: removed,
        meta: useMeta,
        name: (useMeta && useMeta.title) || '',
        tid: (removed.find((r) => r.track_id != null) || {}).track_id ?? null,
      }];
      if (failed > 0) {
        bookmarkUndoToast(
          undoItems,
          `Removed ${ok} of ${targets.length} entries from Bookmarks (${failed} failed${firstErr && firstErr.message ? `: ${firstErr.message}` : ''})`,
          { kind: 'error', opener, openerId: opener && opener.id ? opener.id : null, fromView: state.view, ...(undoOpts || {}) },
        );
      } else {
        bookmarkUndoToast(
          undoItems,
          `Removed from Bookmarks${pending ? ' (on this node until your homeserver answers)' : ''}`,
          { opener, openerId: opener && opener.id ? opener.id : null, fromView: state.view, ...(undoOpts || {}) },
        );
      }
    }
    return ok > 0;
  };
  // Whether the node holds a Pubky session (menus offer homeserver uploads then). Asked once at a
  // time: a page drawn again while the node hasn't answered (Try again on a held playlist) waits on
  // the same question, for 15 s at most: then everyone waiting on it goes on without an answer (a
  // ⋯ menu opens, not cached) and the next call asks again. Only the latest question's answer
  // counts (pubkyGen), or an older one while no answer is known yet (a node that always answers
  // after 15 s), and none asked before the user was forgotten (forgetPubkyUser).
  // (pubkyKnown: waits for the node's answer itself, past the 15 s too: a playlist drawn without
  // the user draws again once it is known; a wait whose draw is out of date (gone) is let go)
  let pubkyAsking = null; let pubkyForgot = 0; let pubkyGen = 0; let pubkyWaiting = [];
  const pubkyHeard = () => { if (state.pubkyUser === undefined) return; const w = pubkyWaiting; pubkyWaiting = []; w.forEach((x) => x.res()); };
  const forgetPubkyUser = () => { state.pubkyUser = undefined; pubkyAsking = null; pubkyForgot++; };
  const pubkyUser = async () => {
    if (phoneMode()) return (state.pubkyUser = (state.me && state.me.pubky) || null);
    if (isListener() || !offers('pubky')) return null;
    if (state.pubkyUser === undefined) {
      if (!pubkyAsking) {
        const asked = pubkyForgot; const gen = ++pubkyGen;
        // (a failed older question says nothing while a newer one may still answer)
        const latest = (anyAnswer) => asked === pubkyForgot && (gen === pubkyGen || (anyAnswer && state.pubkyUser === undefined));
        let waitedOn;
        const answer = api('GET', '/pubky')
          .then((pk) => { if (latest(true)) { state.pubkyUser = (pk && pk.user) || null; state.pubkyStatus = pk; } }, () => { if (latest() && state.pubkyUser === undefined) state.pubkyUser = null; })
          .then(pubkyHeard);
        const mine = pubkyAsking = Promise.race([answer, new Promise((res) => { waitedOn = setTimeout(res, PL_READ_MS); })])
          .finally(() => { clearTimeout(waitedOn); if (pubkyAsking === mine) pubkyAsking = null; });
      }
      await pubkyAsking;
    }
    return state.pubkyUser === undefined ? null : state.pubkyUser;
  };
  const pubkyKnown = (gone) => new Promise((res) => { if (state.pubkyUser !== undefined) res(); else if (!isListener()) { pubkyWaiting = pubkyWaiting.filter((x) => !(x.gone && x.gone())); pubkyWaiting.push({ res, gone }); pubkyUser(); } });
  // A session approved for fewer folders than the node uses: one plain line with the way out.
  // The node's own Pubky session lacks folders: the owner's next log in with Pubky Ring asks for
  // them (one approval, no separate sign-in), so the way there is Log out
  const RESIGN_TEXT = 'This node needs your approval for new folders on your homeserver. Log out and log in again with Pubky Ring to give it.';
  const resignNotice = (pk = state.pubkyStatus) => pk && pk.needs_resign ? `<div class="notice warn resign" role="status"><span>${esc(pk.notice || RESIGN_TEXT)}</span>${state.token ? `<button class="btn sm" data-resign>${icon('logout')} Log out</button>` : '<button class="btn sm primary" data-resign>Approve in Pubky Ring</button>'}</div>` : '';
  // With a token: Log out, as the next log in asks for the folders. A node without one has no log
  // in, so its notice approves them here (Settings › My accounts, the node's own Pubky sign-in).
  const bindResign = (root) => $$('[data-resign]', root).forEach((b) => { if (state.token) wireLogOut(b); else b.onclick = () => settingsAt('accounts', 'resign'); });
  // A sync's answer as one plain line: the re-sign notice instead of a raw 403.
  const syncToast = (r) => { const resign = (r.errors || []).find((e) => e === RESIGN_TEXT); if (resign) { forgetPubkyUser(); return toast(RESIGN_TEXT, 'error'); } toast(`Saved: ${fmtCount(r.pushed)} sent to your homeserver, ${fmtCount(r.pulled)} received${r.errors.length ? `, ${fmtCount(r.errors.length)} errors` : ''}${r.pending ? `; ${fmtCount(r.pending)} more going out in the background` : ''}${(r.notes || []).length ? `. ${r.notes.join(' ')}` : ''}`); };
  // The API serves at most 1000 rows per call; follow the `after` cursor to the end (capped at 50k rows).
  // opts.onPage(n): the rows so far, after each part; opts.wait: ms a part may take before it is given
  // up with STOPPED_ANSWERING (a node that stops answering mid-library doesn't leave it waiting for good)
  const STOPPED_ANSWERING = 'The node stopped answering. Try again.';
  const pageAll = async (path, idOf, unwrap = (r) => r, opts = {}) => {
    const out = []; let after = null;
    for (let i = 0; i < 50; i++) {
      const ac = opts.wait ? new AbortController() : null; let cut = null;
      if (ac) { ac.signal.why = new Error(STOPPED_ANSWERING); cut = setTimeout(() => ac.abort(ac.signal.why), opts.wait); }
      let rows; try { rows = unwrap(await api('GET', `${path}?limit=1000${after != null ? `&after=${after}` : ''}`, undefined, ac ? { signal: ac.signal } : {})); } finally { clearTimeout(cut); }
      out.push(...rows);
      if (opts.onPage && rows.length === 1000) opts.onPage(out.length);
      if (rows.length < 1000) break;
      after = idOf(rows[rows.length - 1]); if (after == null) break;
    }
    return out;
  };
  // Long lists draw a screenful at a time and add more as their end scrolls into view, so a
  // library of 50,000 tracks opens as fast as a small one. `more()` appends the next part and
  // says whether anything is left (it may fetch). Returns a function that stops the growing.
  const growList = (box, more) => {
    const sentinel = document.createElement('div'); sentinel.className = 'grow-more'; sentinel.setAttribute('aria-hidden', 'true');
    box.after(sentinel);
    let busy = false; let done = false;
    const io = new IntersectionObserver(async (es) => {
      if (busy || done || !es.some((e) => e.isIntersecting)) return;
      busy = true;
      try { done = !(await more()); } catch (e) { done = true; toast(e.message, 'error'); }
      busy = false;
      if (done) { io.disconnect(); sentinel.remove(); } else { io.unobserve(sentinel); io.observe(sentinel); }
      // (measured from the page's own scrolling box: a margin around the window is cut off by that
      // box, so the next part was only asked for once the list's end was on screen)
    }, { root: /auto|scroll/.test(getComputedStyle(main).overflowY) ? main : null, rootMargin: '1200px 0px' });
    io.observe(sentinel);
    return () => { done = true; io.disconnect(); sentinel.remove(); };
  };
  // The same over items already in memory: `html(slice, start)` draws a part; `bind()` wires it.
  // `first`: how many the first part draws (a list drawn again where it stands: as many as before).
  const growItems = (box, items, html, bind, step = 120, first = step) => {
    let n = 0;
    const more = () => { const part = items.slice(n, n + (n ? step : first)); if (part.length) { box.insertAdjacentHTML('beforeend', html(part, n)); n += part.length; if (bind) bind(); } return n < items.length; };
    more();
    return n < items.length ? growList(box, more) : () => {};
  };
  // A list's filter that matches nothing says so under the list (the count alone read "0 shown").
  // The line is there, empty, from the start so a screen reader hears it when it fills; it fills
  // once typing pauses (not at each key), and empties at once. No filter box: does nothing.
  // `said`: the line as it was before the list was drawn again; it is there at once and not said
  // again while the same filter still matches nothing.
  const filterNone = (box, what, said = '') => {
    if (!box || !$('#filter')) return () => {};
    const p = document.createElement('p'); p.className = 'muted small filter-none'; p.setAttribute('role', 'status'); p.textContent = said; box.after(p);
    let t = null;
    return (q, n) => {
      clearTimeout(t);
      if (!q || n) { p.textContent = ''; return; }
      const line = `No ${what} matches “${q}”.`;
      if (p.textContent !== line) t = setTimeout(() => { p.textContent = line; }, 250);
    };
  };
  // A–Z on a long list jumps within what the filter shows: the matches from that letter on. While a
  // filter is typed, letters with no match are off; typing (or Escape) unmarks the chosen letter.
  // `matches()` is the filtered list, `key` an item's letter. Returns what the filter calls with
  // its new matches.
  const azJump = (key, matches, draw, none) => {
    const bs = $$('[data-az]', main);
    const mark = (on) => bs.forEach((x) => { x.classList.toggle('on', x === on); x.setAttribute('aria-pressed', String(x === on)); });
    bs.forEach((b) => b.onclick = () => { const list = matches(); const i = list.findIndex((a) => key(a) === b.dataset.az); if (i >= 0) { draw(list.slice(i)); none('', 1); mark(b); } });
    return (list) => { const have = new Set(list.map(key)); bs.forEach((x) => { x.disabled = !have.has(x.dataset.az); }); mark(null); };
  };
  // A client-side filter box for long lists: hides rows/tiles whose text does not contain the query.
  // Library list controls (UX review #7): sort, a favourites toggle and an A–Z jump in one row,
  // remembered per list in this browser.
  const LIST_SORTS = {
    albums: [['name', 'Name'], ['artist', 'Artist'], ['year', 'Year'], ['added', 'Recently added']],
    artists: [['name', 'Name'], ['albums', 'Most albums'], ['added', 'Recently added']],
  };
  const listPref = (kind) => { try { return JSON.parse(localStorage.getItem(`pm.list.${kind}`) || '{}'); } catch { return {}; } };
  const setListPref = (kind, p) => { try { localStorage.setItem(`pm.list.${kind}`, JSON.stringify(p)); } catch { /* no storage */ } };
  // Sorting, a quality chip or Favourites changes which of the current matches show and their
  // order, keeping the filter and keyboard position (`target` finds the control again).
  const renderSortedList = async (control, target = '[data-lsort]') => {
    let query = $('#filter')?.value; let focused = document.activeElement === control;
    const gen = navGen;
    // Removing Sort during loading leaves focus on body. Any later focus transfer cancels
    // restoration, even if the person then dismisses that control (Search followed by Escape).
    const moved = () => { focused = false; };
    // What the person types (or clears with Escape) in the filter meanwhile is what is put back
    const typed = (e) => { if (!e.target || e.target.id !== 'filter') return; if (e.type === 'input') query = e.target.value; else if (escKey(e)) query = ''; };
    document.addEventListener('focusin', moved, { capture: true, once: true, signal: navCtl.signal });
    document.addEventListener('input', typed, { capture: true, signal: navCtl.signal });
    document.addEventListener('keydown', typed, { capture: true, signal: navCtl.signal });
    try {
      // A redraw of the same page while it sorts (the library changed) replaces the list again: the
      // filter goes back after each render, the focus once the newest is done. (A redraw that
      // keeps the page on screen meanwhile, keepList, puts back the filter and focus itself.)
      state.drawnPage = null; if (state.placeHold) state.placeHold();
      const rendered = render(); let drawing = lastDrawing;
      await rendered;
      for (;;) {
        if (gen !== navGen) return;
        const filter = $('#filter');
        if (filter && query != null) { filter.value = query; filter.oninput?.(); }
        if (drawing === lastDrawing) break;
        drawing = lastDrawing; await drawing.done;
      }
      if (focused && document.activeElement === document.body) $(target, main)?.focus({ preventScroll: true });
    } finally { document.removeEventListener('focusin', moved, true); document.removeEventListener('input', typed, true); document.removeEventListener('keydown', typed, true); }
  };
  // Albums with nothing to show: says which choice left it empty (Favourites, a quality, or both)
  const albumsNone = (fav, focus, anyFav) => (fav && focus && anyFav ? ['No bookmarked albums of this quality', 'None of your bookmarked albums has a file of this quality.']
    : fav ? ['No bookmarked albums', 'Open an album and press its bookmark to see it here.']
      : ['No albums of this quality', 'No album has a file of this quality.']);
  // A hearted album MusicBrainz doesn't know yet is kept on this node as album:<id>
  // An album's heart: kept on the node (album:<id>), or on its release or its release group (the
  // album page and Discover heart the group)
  const albumFav = (a) => !!((state.favAlbumIds && state.favAlbumIds.has(Number(a.id))) || (state.favUris && (state.favUris.has(`album:${a.id}`) || (a.release_mbid && state.favUris.has(`https://musicbrainz.org/release/${a.release_mbid}`)) || (a.release_group_mbid && state.favUris.has(`https://musicbrainz.org/release-group/${a.release_group_mbid}`)))));
  const NAME_ORDER = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
  const sortList = (kind, list, how) => {
    // (one collator for every comparison: localeCompare with options makes one per call, which was
    // most of the time Albums and Artists took to open on a big library; each name's key once)
    const by = (f) => list.map((x) => [String(f(x) || ''), x]).sort((a, b) => NAME_ORDER.compare(a[0], b[0])).map((p) => p[1]);
    if (kind === 'albums') {
      if (how === 'artist') return by((a) => `${a.album_artist || ''}\u0000${a.title}`);
      if (how === 'year') return [...list].sort((a, b) => (b.year || 0) - (a.year || 0));
      if (how === 'added') return [...list].sort((a, b) => (b.id || 0) - (a.id || 0));
      return by((a) => a.title);
    }
    if (how === 'albums') return [...list].sort((a, b) => (b.albums || 0) - (a.albums || 0));
    if (how === 'added') return [...list].sort((a, b) => (b.id || 0) - (a.id || 0));
    return by((a) => a.name);
  };
  // (letters that don't split into a base letter go under the one they sort with, so "Œuvre" is
  // under O and "#" stays first or last in the A–Z row)
  const AZ_BASE = { Æ: 'A', Ɓ: 'B', Đ: 'D', Ð: 'D', Ɗ: 'D', Ə: 'E', Ħ: 'H', Ɨ: 'I', Ł: 'L', Ŋ: 'N', Œ: 'O', Ø: 'O', Ŧ: 'T', Ƶ: 'Z' };
  const firstLetter = (x) => { let c = String(x || '').trim().charAt(0).toUpperCase().normalize('NFKD').charAt(0); c = AZ_BASE[c] || c; return /[A-Z]/.test(c) ? c : '#'; };
  const listControls = (kind, pref, letters) => `<div class="listbar"><label class="small muted">Sort <select class="input sm" data-lsort aria-label="Sort">${LIST_SORTS[kind].map(([k, l]) => `<option value="${k}" ${pref.sort === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>${kind === 'albums' ? `<button class="chip ${pref.fav ? 'on' : ''}" data-lfav aria-pressed="${!!pref.fav}">${icon(pref.fav ? 'bookmark-fill' : 'bookmark')} Bookmarks</button>` : ''}${letters.length > 1 ? `<span class="azbar" role="group" aria-label="Jump to a letter">${letters.map((l) => `<button class="az" data-az="${l}" aria-pressed="false">${l}</button>`).join('')}</span>` : ''}</div>`;
  // Off while there is nothing to filter: what was typed stays and applies again once there is.
  // On a phone it shows only "Filter" (the heading above names the list; its name stays whole):
  // "Filter songs" didn't fit beside Play all and + with a larger font size
  const filterBox = (name, off = false) => `<input class="input filter" id="filter" type="search" placeholder="${esc(shellMode() === 'phone' ? 'Filter' : name)}" aria-label="${esc(name)}"${off ? ' disabled' : ''}>`;
  // (a load started before a newer one, or before the albums were let go (the library changed),
  // doesn't keep its answer: forgetAlbums)
  let albumsLoad = null;
  const forgetAlbums = () => { state.albums = null; albumsLoad = null; state.libAlbumKeys = null; };
  const albumsAll = async () => {
    if (!state.albums) {
      const load = albumsLoad = Promise.all([pageAll('/library/albums', (a) => a.id), api('GET', '/library/albums/formats').catch(() => [])]);
      const [albums, formats] = await load;
      if (load !== albumsLoad) return albums;
      state.albums = albums; state.formats = new Map(formats.map((f) => [f.album_id, f]));
    }
    return state.albums;
  };
  // Roon-style Focus: which albums have a file of this quality.
  const FOCUS = [['', 'All'], ['hi_res', 'Hi-res'], ['dsd', 'DSD'], ['cd', 'CD quality'], ['lossless', 'Lossless'], ['lossy', 'Lossy']];
  const inFocus = (a, focus) => {
    if (!focus) return true;
    const f = fmtOf(a.id); if (!f) return false;
    switch (focus) { case 'hi_res': return f.hi_res; case 'dsd': return f.dsd; case 'cd': return f.lossless && !f.hi_res && !f.dsd; case 'lossless': return f.lossless; case 'lossy': return !f.lossless; default: return true; }
  };
  // One choice, like Favourites beside it: a named group whose chosen button is pressed. Shown
  // only when a quality narrows the albums (or one is chosen): no lone All without format data.
  const focusChips = (albums) => {
    const counts = FOCUS.map(([k]) => (k ? albums.filter((a) => inFocus(a, k)).length : albums.length));
    if (!state.focus && !counts.some((n, j) => j && n && n < albums.length)) return '';
    return `<div class="chips qualchips" role="group" aria-label="Quality">${FOCUS.map(([k, label], j) => { const n = counts[j]; return (k && !n) ? '' : `<button class="chip ${state.focus === k ? 'on' : ''}" data-focus="${k}" aria-pressed="${state.focus === k}">${label}${k ? ` <span class="count">${n}</span>` : ''}</button>`; }).join('')}</div>`;
  };

