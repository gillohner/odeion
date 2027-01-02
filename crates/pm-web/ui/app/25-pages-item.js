        case 'item': {
          // This render's generation: an answer (or failure) from an older render, or from a page
          // left meanwhile, is dropped (the same page opened again is a newer render)
          const gen = state.pageGen = (state.pageGen || 0) + 1;
          const { kind, id } = state.viewArg;
          const live = () => gen === state.pageGen && state.view === 'item' && state.viewArg.id === id;
          await pubkyUser();
          // Account discovery can finish after Back has restored another page.
          if (!live()) return;
          // Try again asks the node to fetch the service's lists again, once
          const from = state.viewArg.from ? `from=${encodeURIComponent(state.viewArg.from)}` : '';
          const q = [state.viewArg.refresh ? 'refresh=1' : '', from].filter(Boolean).join('&');
          const refresh = q ? `?${q}` : ''; delete state.viewArg.refresh;
          const prefetched = state.itemPrefetch && state.itemPrefetch.kind === kind && state.itemPrefetch.id === String(id) && state.itemPrefetch.from === (state.viewArg.from || '') && !q.includes('refresh=1') ? state.itemPrefetch.pg : null;
          state.itemPrefetch = null;
          const pageKey = `item:${kind}:${id}`; const again = (!refresh || !!from) && redrawing(pageKey);
          if (!again) loading();
          const inPage = () => main.contains(document.activeElement) && document.activeElement !== main;
          const hadFocus = again && inPage();
          const act = watchAct(hadFocus);
          let pg; let rk;
          try { [pg, rk] = await Promise.all([prefetched ? Promise.resolve(prefetched) : api('GET', `/item/${kind}/${encodeURIComponent(id)}${refresh}`), loadSvcRank()]); }
          catch (e) {
            act.stop();
            // (the keyboard may have gone on to another control of the page meanwhile: that one goes too)
            if (!live()) return; const still = inPage(); state.drawnPage = null; if (state.placeHold) state.placeHold();
            // A library item the node doesn't have (removed or merged by a rescan, an old link or
            // bookmark, or the page open while it went) says so in words, not "no album 7", and
            // offers no Try again: asking again can't bring it back. Back leads on.
            const gone = e && e.status === 404 && /^lib-\d+$/.test(String(id));
            const mbUrl = e && e.status === 404 && phoneMode() && !offers('discover') && /^(?:mb-|isrc-)/.test(String(id)) ? webUrl(uriOf(kind, id)) : null;
            const back = phoneMode() && !offers('library')
              ? (offers('songs') ? ['downloads', 'My songs'] : [phoneHome(), VIEW_LABELS[phoneHome()] || 'Discover'])
              : ({ artist: ['artists', 'Artists'], song: ['tracks', 'Songs'] }[kind] || ['albums', 'Albums']);
            const notHere = offers('songs') ? `This ${kind} isn’t in My songs on this phone.` : `This ${kind} isn’t on this phone.`;
            main.innerHTML = backBtn(...back) + (gone ? `<div class="notice" role="status" data-gone>This ${kind} isn’t in the library any more.</div>`
              : mbUrl ? `<div class="notice" role="status" data-gone>${notHere} <a class="btn sm lineact" href="${esc(mbUrl)}" target="_blank" rel="noopener">${icon('external')} Open on MusicBrainz</a></div>`
                : failedHtml(e));
            if ((still || (hadFocus && !act.acted())) && lostFocus()) { const to = $('[data-failed] [data-retry]', main) || $('[data-back]', main); if (to) to.focus({ preventScroll: true }); }
            break;
          }
          act.stop();
          if (!live()) return;
          // The node leaves empty lists out of its answer.
          for (const k of ['songs', 'albums', 'versions', 'also_on', 'about', 'open_on', 'connect', 'joined']) pg[k] = pg[k] || [];
          // One page for several sources of an artist or album: its own id is the first source's, not
          // always the one the page was opened with

          // (a library song with no title is "Untitled", as on its row)
          state.itemTitle = pg.title || (pg.source_id === 'library' ? 'Untitled' : `Untitled on ${pg.source}`); state.itemSection = pg.section;
          // (and a screen reader's current page with it: Library stays marked for library items)
          const itemTab = state.tab || (LIB_VIEWS.includes(pg.section) ? 'library' : null);
          $$('.nav-item').forEach((b) => { const on = b.dataset.view === itemTab; b.classList.toggle('on', on); if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
          const fallback = { artist: pg.artist && pg.artist.name, album: kind === 'album' ? pg.title : '', album_id: kind === 'album' ? pg.id : null, image: pg.image };
          const songs = pg.songs || [];
          const rawTarget = pg.target && (pg.target.uri || pg.target.track_id != null || pg.target.album_id != null || pg.target.artist_id != null) ? pg.target : {};
          const target = rawTarget;
          // What comments are about: the song's own link, else this item's (a web link only). The
          // section is drawn, and the comments asked for, only for who may comment: can('owner_music')
          const commentUri = offers('pubky') ? [pg.song_uri, target && target.uri, pg.link].find((u) => /^https?:\/\//.test(u || '')) || '' : '';
          const qs = Object.keys(target).length ? new URLSearchParams(Object.entries(target).map(([k, v]) => [k, String(v)])).toString() : '';
          // Tags go on the song (every source) or on exactly this source's link (STEWARD-UX-INSTANCES 3),
          // each on its own URI: without a MusicBrainz identity there is only the link, never a guess
          const localRef = target.track_id != null || target.album_id != null || target.artist_id != null;
          const songRef = localRef ? target : pg.song_uri ? { uri: pg.song_uri } : /^https:\/\/musicbrainz\.org\//.test(target.uri || '') ? target : null;
          const linkRef = pg.link && pg.link !== (songRef && songRef.uri) ? { uri: pg.link } : !songRef && target.uri ? target : null;
          const hereName = pg.source === 'Your library' ? 'your library' : pg.source;
          const refQs = (r) => new URLSearchParams(Object.entries(r).map(([k, v]) => [k, String(v)])).toString();
          // An item with no identity yet (needs_match) takes no tags: the hero says so and leads to a match
          const ownTags = (ref) => (!ref || !canTag() ? Promise.resolve({ tags: null }) : api('GET', `/tags?${refQs(ref)}`).then((r) => ({ tags: r.needs_match ? null : r.tags || [], needsMatch: !!r.needs_match, uri: r.uri || null })).catch((e) => ({ tags: null, unread: !(e && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) })));
          // (unread: the node couldn't read them just now, so asking again can help; a 4xx (a link the node
          // can't keep tags on) takes none, and the group says nothing of yours)
          const reviewRead = isListener() || !offers('reviews') ? 0 : nextReviewRead();
          const [songOwn, linkOwn, myReview] = await Promise.all([
            ownTags(songRef), ownTags(linkRef),
            !qs || !reviewRead ? Promise.resolve(undefined) : api('GET', `/reviews?${qs}`).then((r) => (r.needs_match ? undefined : (r.reviews || [])[0] || null)).catch(() => undefined),
          ]);
          if (!live()) return;
          // The hero's tag groups. Public tags and people come from Pubky for each group's own URI: for a
          // library item the one the node keeps its tags on (GET /tags says; a listener's page asks
          // Pubky), never the page's guess. The page's on_pubky stands in only when it is that URI.
          const shownSong = !!songRef && !songOwn.needsMatch;
          const songUri = localRef ? songOwn.uri : songRef && songRef.uri;
          const songUnmatched = kind === 'song' && localRef && songOwn.tags != null && !songUri && !pg.uri; // (a page with the song's link is matched, though its tags may have none to go on yet)
          // Drawn again: the last answers this page had stand in until the new ones come (pubKey)
          if (!again || heroPub.page !== pageKey) heroPub = { page: pageKey, by: new Map() };
          const kept = heroPub.by;
          const pubKey = (g) => `${g.scope}|${refQs(g.ref)}`;
          // (kept: { ask, p }; p null when the newest answer said "no identity")
          const keptOf = (scope, ref) => { const k = kept.get(pubKey({ scope, ref })); return k && k.p; };
          const canPubTags = offers('discover') || offers('home');
          const pubFrom = (uri, scope, ref) => (!canPubTags ? { state: 'none', tags: [], faces: {} } : uri && pg.on_pubky && pg.on_pubky.uri === uri ? { state: 'ok', tags: pg.on_pubky.tags || [], faces: pg.on_pubky.faces || {} } : scope === 'song' && songUnmatched ? { state: 'none', tags: [], faces: {}, unknown: true } : keptOf(scope, ref) ? { ...keptOf(scope, ref), kept: true } : { state: 'loading', tags: [], faces: {} });
          const linkName = pg.source || 'source';
          const tagGroups = !(offers('tags') || canPubTags) ? [] : [
            ...(shownSong ? [{ scope: 'song', name: `On this ${kind}`, ref: songRef, own: songOwn.tags, unread: !!songOwn.unread, pub: pubFrom(songUri, 'song', songRef) }] : []),
            ...(linkRef ? [{ scope: 'link', name: `On the ${linkName} link`, ref: linkRef, own: linkOwn.tags, unread: !!linkOwn.unread, pub: pubFrom(linkRef.uri, 'link', linkRef) }] : []),
          ];
          const htKey = `${kind}:${id}:${++heroTagsGen}`;
          const suggTarget = songRef || linkRef || (target && (target.track_id != null || target.album_id != null || target.artist_id != null || target.uri) ? target : null);
          const initSugg = Array.isArray(pg.suggested_tags) ? pg.suggested_tags : (Array.isArray(pg.suggested) ? pg.suggested : null);
          const ht = { key: htKey, page: `${kind}:${id}`, title: state.itemTitle, kind, linkName, groups: tagGroups, canEdit: canTag(), note: '', match: null, open: state.heroTagsOpen && state.heroTagsOpen.page === `${kind}:${id}` ? state.heroTagsOpen.set : new Set(), suggested: initSugg };
          // No identity: say so; the owner's album or song leads to matching it so it can be tagged
          const unmatched = () => {
            ht.note = 'Not matched to MusicBrainz yet, so other apps can\'t tell what it is.';
            ht.match = !(isOwner() && offers('library-admin')) ? null
              : kind === 'album' ? { label: 'Match this album to tag it', tracks: songs.map((t) => t.track_id).filter((x) => x != null) }
              : kind === 'song' && target.track_id != null && !pg.uri ? { label: 'Match this song to publish tags', trackId: target.track_id, track: { id: target.track_id, title: pg.title, artists: pg.artist ? [{ name: pg.artist.name }] : [], duration_ms: pg.total_ms || 0 } }
              : null;
          };
          if (localRef && (songOwn.needsMatch || songUnmatched)) unmatched();
          else if (!songRef && linkRef) ht.note = `Tags here go on this ${linkName} link only: no MusicBrainz ${kind} is known for it here.`;
          state.heroTagsOpen = { page: `${kind}:${id}`, set: ht.open };
          const favKey = pg.uri;
          const favCanonKeys = () => {
            const keys = [];
            if (favKey) keys.push(favKey);
            if (target.uri && !keys.includes(target.uri)) keys.push(target.uri);
            if (pg.song_uri && !keys.includes(pg.song_uri)) keys.push(pg.song_uri);
            const sc = favKey && state.savedCanonOf && state.savedCanonOf.get(favKey);
            if (sc && !keys.includes(sc)) keys.push(sc);
            return keys;
          };
          const isFav = () => !!(
            (target.album_id != null && state.favAlbumIds && state.favAlbumIds.has(Number(target.album_id)))
            || (target.artist_id != null && state.favArtistIds && state.favArtistIds.has(Number(target.artist_id)))
            || (state.favUris && (
              favCanonKeys().some((k) => state.favUris.has(k))
              || (target.track_id != null && state.favUris.has(`track:${target.track_id}`))
              || (target.album_id != null && state.favUris.has(`album:${target.album_id}`))
              || (target.artist_id != null && state.favUris.has(`artist:${target.artist_id}`))
            ))
          );
          const fav = isFav();
          const sectionName = { albums: 'Albums', artists: 'Artists', tracks: 'Songs', home: 'Home', playlists: 'Collections' }[pg.section] || 'Home';
          const pf = pg.plays_from;
          const where = pf ? (pf.service === 'library' ? 'your library' : (SERVICE_NAMES[pf.service] || pf.service) + (pf.mode === 'preview' ? ' (previews)' : '')) : null;
          // Honest about both: where this page is from, and how it plays here (STEWARD-UX-INSTANCES 7)
          const ownSvc = pg.source_id || (kind && String(id).startsWith('lib-') ? 'library' : 'link');
          const isGlobal = ownSvc === 'global';
          const ownName = ownSvc === 'library' ? 'Your library' : pg.source;
          // The cover's badge: an album or song page says where it is from; an artist has no cover
          const joined = pg.joined.length > 0;
          const heroBadge = kind === 'artist' ? '' : coverBadge(joined && pf ? pf.service : ownSvc);
          // What Play will do, from the node's one decision (plays_from + plays_note)
          const playsHere = !pf ? (pg.connect.length ? `plays on ${pg.connect.map((c) => SERVICE_NAMES[c] || c).join(', ')}` : '') : pf.service === ownSvc ? (pf.mode === 'preview' ? '30 s preview' : '') : pf.mode === 'connect' ? `plays on your ${SERVICE_NAMES[pf.service] || pf.service} device` : `plays from ${where}${isGlobal ? '' : ' here'}`;
          const eyebrow = (joined ? [{ album: 'Album', artist: 'Artist' }[kind], pf && pf.mode === 'preview' ? '30 s preview' : ''] : [`${{ song: 'Song', album: 'Album', artist: 'Artist' }[kind]}${isGlobal ? '' : ownSvc === 'library' ? ' in your library' : ` on ${pg.source}`}`, pg.plays_note && !isGlobal ? `${pg.plays_note.charAt(0).toLowerCase()}${pg.plays_note.slice(1)}` : '', playsHere]).filter(Boolean).join(' · ');
          // A library song by several artists ("Sefa, Dr. Peacock"): the node names them as one credit
          // with the first one's page, so the song's track read (hydrateArtistCredits, as in song rows
          // and the player) makes each artist their own link; until it answers, the one link stays
          const creditTrack = kind === 'song' && target.track_id != null && pg.artist && pg.artist.id && /[,;&/]/.test(pg.artist.name) ? target.track_id : null;
          const artistLink = (a) => (creditTrack != null ? `<span data-credit-track="${esc(creditTrack)}">${a}</span>` : a);
          const by = [pg.artist ? (pg.artist.id ? artistLink(`<a class="lnk" id="iartist"${hrefAttr(pathFor('item', { kind: 'artist', id: pg.artist.id }))}>${esc(pg.artist.name)}</a>`) : `<a class="lnk" id="iartistq"${hrefAttr(pathFor('search', { q: pg.artist.name }))}>${esc(pg.artist.name)}</a>`) : '', pg.album ? (pg.album.id ? `<a class="lnk" id="ialbum"${hrefAttr(pathFor('item', { kind: 'album', id: pg.album.id }))}>${esc(pg.album.name)}</a>` : esc(pg.album.name)) : '', pg.year].filter(Boolean).join(' · ');
          const empty = (t) => `<p class="muted small">${t}</p>`;
          // (Shuffle from two songs, as Bookmarks and a genre have it: an album or an artist with one song
          // would play the same as Play. Still drawn while the songs are on their way (pending, or a link
          // still being read), and with none listed, where Play and Shuffle start the album or artist
          // found on a service; once drawn, kept when the page is drawn again (the songs a slow service
          // sends later): the row doesn't move)
          const oneSong = songs.length === 1 && !pg.pending && !pg.reading && !(again && $('#ishuffle', main));
          // An artist in the app without a node, with no songs on the page: they are on their way, the
          // service didn't send them, or it has none. Play then takes songs from the releases
          const phoneArtist = kind === 'artist' && phoneMode();
          const fromReleases = pg.albums.length ? ' Play takes songs from the releases below.' : '';
          const noTopSongs = () => (pg.pending ? '<p class="muted small" role="status"><span class="spin"></span> Getting the top songs…</p>'
            : pg.songs_failed ? `<p class="muted small" data-songsfailed>${esc(pg.source)} didn’t send the top songs.${fromReleases} <button type="button" class="btn sm again" data-songsretry>Try again</button></p>`
              : empty(fromReleases ? `${esc(pg.source)} lists no top songs.${fromReleases}` : `Nothing by ${esc(pg.title)} plays on ${esc(pg.source)} here.`));
          const songsTitle = kind === 'artist' ? 'Top songs' : kind === 'song' ? 'Song' : 'Songs';
          const songsInfo = songs.length ? `${songs.length} song${songs.length === 1 ? '' : 's'}${pg.total_ms ? ' · ' + mins(pg.total_ms) : ''}` : '';
          const instName = (v) => (v.source === 'library' ? 'Your library' : SERVICE_NAMES[v.source] || String(v.label || v.source).split(' · ')[0]);
          // The source line (STEWARD-UX-PLAYER-SOURCES §1): a quiet line under the title. This page's
          // own source first; then the same recording on services that are on and working, in the
          // owner's play order; the rest behind "more". Services switched off are left out.
          rk = rk && !rk.failed ? rk : (state.svcRank && !state.svcRank.failed ? state.svcRank : null);
          const alsoSvc = (v) => srcSvc(v.source);
          const alsoAll = rankSvc(pg.also_on.map((v, k) => ({ v, k })).filter(({ v }) => !(rk && rk.off.has(alsoSvc(v)))), ({ v }) => alsoSvc(v), rk);
          const nowHere = ({ v }) => !v.maybe && (!rk || rk.healthy.has(alsoSvc(v)));
          const alsoFirst = alsoAll.filter(nowHere);
          const alsoMore = alsoAll.filter((x) => !nowHere(x)).sort((a, b) => !!a.v.maybe - !!b.v.maybe);
          // A link Pinakes calls only probable: said as that, opens in its service, and nothing plays from it
          const maybeItem = ({ v }) => `<span class="src">${svcBadge(alsoSvc(v))}<span>${esc(instName(v))} <span class="muted">(probably)</span></span>${webUrl(v.url) ? `<a class="chiplink" href="${esc(webUrl(v.url))}" target="_blank" rel="noopener" title="Probably this song: open in ${esc(instName(v))} (new tab)" aria-label="Probably this song: open in ${esc(instName(v))} (new tab)">${icon('external')}</a>` : ''}</span>`;
          const alsoItem = ({ v, k }) => v.maybe ? maybeItem({ v }) : `<span class="src">${svcBadge(alsoSvc(v))}${v.page ? `<button type="button" class="lnk" data-also="${k}" title="${esc(v.label)}">${esc(instName(v))}</button>` : `<span>${esc(instName(v))}</span>`}${v.uri || v.source === 'library' || /^(tidal|deezer)$/.test(v.source) || ytOf(v.url) ? `<button class="chiplink" data-aplay="${k}" title="Play from ${esc(instName(v))}" aria-label="Play from ${esc(instName(v))}">${icon('play')}</button>` : ''}${webUrl(v.url) ? `<a class="chiplink" href="${esc(webUrl(v.url))}" target="_blank" rel="noopener" title="Open in ${esc(instName(v))} (new tab)" aria-label="Open in ${esc(instName(v))} (new tab)">${icon('external')}</a>` : ''}</span>`;
          // Artists and albums (TASK-pinakes-social-ux F6): "Also on" is a row of service icons next to
          // Play/Shuffle, the working services first. One opens the service's page here when the node
          // plays from it (on and working: Play is there), else the service's site (every link has a
          // page here, so `page` alone says nothing). Songs keep the source line with its play buttons.
          const iconAlso = kind === 'artist' || kind === 'album';
          const playsHereFrom = (v) => !!v.page && (rk ? rk.healthy.has(alsoSvc(v)) : alsoSvc(v) === 'library');
          // Two groups (owner, 2026-11-04): "Also on" switches to that service's page here (the node
          // plays from it, or only its page exists); "Open in" leaves Odeion for the service's site in
          // a new tab. A service that does both sits in Also on; its site is in ⋯ › Open in…
          const switchHere = ({ v }) => playsHereFrom(v) || (!!v.page && !webUrl(v.url));
          const alsoHere = alsoAll.filter(switchHere); const openOut = alsoAll.filter((x) => !switchHere(x) && webUrl(x.v.url));
          const alsoIcon = ({ v, k }) => { const name = instName(v); return `<button type="button" class="icon-btn also-ico" data-also="${k}" title="Switch to ${esc(name)}" aria-label="Switch to ${esc(name)}">${svcBadge(alsoSvc(v))}</button>`; };
          const openIcon = ({ v }) => { const name = instName(v); return `<a class="icon-btn also-ico" href="${esc(webUrl(v.url))}" target="_blank" rel="noopener" title="Open in ${esc(name)} (new tab)" aria-label="Open in ${esc(name)} (new tab)">${svcBadge(alsoSvc(v))}</a>`; };
          const alsoIcons = !iconAlso ? '' : (alsoHere.length ? `<span class="also-icons" role="group" aria-labelledby="alsolabel"><span class="also-label muted small" id="alsolabel">Also on</span>${alsoHere.map(alsoIcon).join('')}</span>` : '')
            + (openOut.length ? `<span class="also-icons open-in" role="group" aria-labelledby="openinlabel"><span class="also-label muted small" id="openinlabel">Open in ${icon('external')}</span>${openOut.map(openIcon).join('')}</span>` : '');
          const [lineFirst, lineMore] = iconAlso ? [[], []] : [alsoFirst, alsoMore];
          const ownItem = `<span class="src own" title="This page is ${esc(ownName)}'s">${svcBadge(ownSvc === 'library' ? 'library' : ownSvc)}<span>${esc(ownName)}</span>${webUrl(pg.link) ? `<a class="chiplink" href="${esc(webUrl(pg.link))}" target="_blank" rel="noopener" title="Open in ${esc(ownName)} (new tab)" aria-label="Open in ${esc(ownName)} (new tab)">${icon('external')}</a>` : ''}</span>`;
          // (nothing but the page's own source, with no link out, says only what the eyebrow says:
          // "Album in your library" over "From Your library". No line then; the global page link stays)
          const lineEmpty = joined || (!lineFirst.length && !lineMore.length && (isGlobal || !webUrl(pg.link)));
          // An album that several sources have: each with its quality, the one that plays marked; a
          // press plays the album from another one, this time (the order stays in Settings › Playback)
          const availLine = kind === 'album' && pg.joined.length > 1 ? `<div class="srcline" id="iavail" role="group" aria-labelledby="iavaillabel"><span class="muted" id="iavaillabel">Available in</span>${pg.joined.map((v, k) => { const on = !!pf && pf.service === v.source; return `<button type="button" class="chip sm${on ? ' on' : ''}" data-avail="${k}" aria-pressed="${on}" title="Play from ${esc(instName(v))}">${svcBadge(v.source)}${esc(v.label)}</button>`; }).join('')}</div>` : '';
          const alsoLine = availLine + (lineEmpty ? '' : `<div class="srcline" id="ialso">${isGlobal ? '<span class="muted">On</span>' : `<span class="muted">From</span>${ownItem}`}${!isGlobal && lineFirst.length ? '<span class="muted">· also</span>' : ''}${lineFirst.map(alsoItem).join('')}${lineMore.length ? `<span class="srcmore-wrap">${!isGlobal && !lineFirst.length ? '<span class="muted" aria-hidden="true">·</span>' : ''}<button type="button" class="lnk srcmore" data-srcmore aria-label="Show ${lineMore.length} more source${lineMore.length === 1 ? '' : 's'}">${lineFirst.length || !isGlobal ? `${lineMore.length} more` : `${lineMore.length} services`}</button></span><span class="srcrest" hidden>${lineMore.map(alsoItem).join('')}</span>` : ''}</div>`)
            + (pg.source_id !== 'global' && pg.song_uri && !joined ? `<p class="small to-global"><a class="lnk" id="iglobal"${hrefAttr(pathFor('item', { kind, id: idOf(pg.song_uri) }))}>All about this ${kind}\u00a0→</a> <span class="muted">every source, versions and tags</span></p>` : '');
          const versionChip = (v, k) => `<span class="chip">${svcBadge(v.source === 'library' ? 'library' : v.source)} ${esc(v.label)}${v.uri || /^(tidal|deezer)$/.test(v.source) || v.source === 'library' || ytOf(v.url) ? ` <button class="chiplink" data-vplay="${k}" title="Play this version">${icon('play')}</button>` : ''}${webUrl(v.url) ? ` <a class="chiplink" href="${esc(webUrl(v.url))}" target="_blank" rel="noopener" title="Open">${icon('external')}</a>` : ''}</span>`;
          // Deep link with no history: back goes to the parent (song → album → artist → section).
          const parent = kind === 'song' && pg.album && pg.album.id ? { kind: 'album', ...pg.album } : kind !== 'artist' && pg.artist && pg.artist.id ? { kind: 'artist', ...pg.artist } : null;
          const crumbs = kind === 'artist' ? [] : [pg.artist && pg.artist.id ? ['artist', pg.artist] : null, kind === 'song' && pg.album && pg.album.id && pg.album.name !== state.itemTitle ? ['album', pg.album] : null].filter(Boolean);
          const crumbBar = crumbs.length ? `<nav class="crumbs" aria-label="Breadcrumb"><ol>${crumbs.map(([k, l]) => `<li><a class="lnk" data-crumb-kind="${k}" data-crumb-id="${esc(l.id)}"${hrefAttr(pathFor('item', { kind: k, id: l.id }))}>${esc(l.name)}</a></li>`).join('')}<li aria-current="page">${esc(state.itemTitle || '')}</li></ol></nav>` : '';
          if (isListener()) pg.about = pg.about.filter((f) => f.label !== 'File');
          // About (F6): the article's opening (Wikipedia in the reader's language, or TheAudioDB) with
          // its link and licence, the picture's Commons credit, then the facts. With an article it
          // sits under the header; without one it stays at the end of the page. A function: when open
          // sources answer later (about_pending) it is redrawn in place.
          const aboutTop = !!(pg.about_text && pg.about_text.text); // artist, album and song (F5: the same About everywhere)
          // A file is its name; where it is on the node's disk is a tooltip, not page text (UX sweep A21)
          const fileFact = (f) => { if (f.label !== 'File' || !/[\\/]/.test(String(f.value || ''))) return esc(f.value); const v = String(f.value); const name = v.split(/[\\/]/).pop(); return `<span class="filefact" title="${esc(v)}">${esc(name)}</span>`; };
          // With an article the page shows the music first (owner, 2026-11-05: "the page shows
          // artist metadata and songs but not less relevant metadata directly"): the blurb and one
          // facts line under the hero, the ids, links and credits in Details at the foot. The node
          // says which fact is which (`kind`: fact or ref).
          const isRef = (f) => f.kind === 'ref';
          const factValue = (f) => (webUrl(f.href) ? `<a href="${esc(webUrl(f.href))}" target="_blank" rel="noopener">${esc(f.value)}</a>` : fileFact(f));
          const aboutTopHtml = (p) => {
            const at = p.about_text;
            // The text's source right after it (Wikipedia, TheAudioDB…); its licence sits in Details
            const wiki = at && at.url && at.source && webUrl(at.url) ? ` <a class="small wikilink" href="${esc(webUrl(at.url))}" target="_blank" rel="noopener">${esc(at.source)}</a>` : '';
            const facts = p.about.filter((f) => !isRef(f) && f.label !== 'In your library');
            const lib = p.about.find((f) => f.label === 'In your library');
            return `<section class="section about-top" id="iabout"><div class="section-head"><h3>About</h3></div><p class="blurb clamp" id="iblurb"${at.lang ? ` lang="${esc(at.lang)}"` : ''}>${esc(at.text)}</p><p class="blurb-foot"><button type="button" class="lnk small" id="iblurbmore" aria-controls="iblurb" aria-expanded="false" hidden>More</button>${wiki}</p>${facts.length ? `<p class="facts-line">${facts.map((f) => `<span class="fact" title="${esc(f.label)}">${f.label === 'Active' ? 'Active ' : ''}${esc(f.value)}</span>`).join('<span class="dot" aria-hidden="true"> · </span>')}</p>` : ''}${lib ? `<p class="muted small libline">In your library: ${esc(lib.value)}</p>` : ''}</section>`;
          };
          const aboutDetailsHtml = (p) => {
            const refs = p.about.filter(isRef);
            const credit = aboutCredit(p);
            if (!refs.length && !credit) return '<section class="section" id="idetails" hidden></section>';
            return `<details class="section idetails" id="idetails"${detailsOpen ? ' open' : ''}><summary><h3>Details</h3></summary>${credit}${refs.length ? `<dl class="kv">${refs.map((f) => `<dt>${esc(f.label)}</dt><dd>${factValue(f)}</dd>`).join('')}</dl>` : ''}</details>`;
          };
          const aboutHtml = (p) => {
            const at = p.about_text;
            const clamp = !!(at && at.text);
            const blurbText = (at && at.text) || p.blurb;
            const credit = aboutCredit(p);
            // Nothing known (a service's page with no catalogue match): no About at all, only its
            // place at the foot, so an answer that comes later (about_pending) still lands there
            if (!blurbText && !credit && !p.about.length) return '<section class="section" id="iabout" hidden></section>';
            return `<section class="section" id="iabout"><div class="section-head"><h3>About</h3></div>${blurbText ? `<p class="blurb${clamp ? ' clamp' : ''}" id="iblurb"${at && at.lang ? ` lang="${esc(at.lang)}"` : ''}>${esc(blurbText)}</p>${clamp ? '<button type="button" class="lnk small" id="iblurbmore" aria-controls="iblurb" aria-expanded="false" hidden>More</button>' : ''}` : ''}${credit}${p.about.length ? `<dl class="kv">${p.about.map((f) => `<dt>${esc(f.label)}</dt><dd>${webUrl(f.href) ? `<a href="${esc(webUrl(f.href))}" target="_blank" rel="noopener">${esc(f.value)}</a>` : fileFact(f)}</dd>`).join('')}</dl>` : ''}</section>`;
          };
          const oldColls = again ? $('#icollections', main) : null;
          const oldConcerts = again ? $('#iconcerts', main) : null;
          const prevDetails = again ? $('#idetails', main) : null;
          let detailsOpen = prevDetails ? prevDetails.open : window.innerWidth >= 600;
          const wasBlurbOpen = again ? !!($('#iblurbmore', main) && $('#iblurb', main) && !$('#iblurb', main).classList.contains('clamp')) : false;
          const wasNotesOpen = again ? !!($('#notesmore', main) && $('#notes', main) && !$('#notes', main).classList.contains('clamp')) : false;
          if (again) saveCommentPlace();
          const place = again ? keepPlace() : null;
          const ha = again ? document.activeElement : null;
          const haScope = ha && ha.matches('#htags input[data-htag-add]') ? ha.dataset.htagAdd : null;
          const haSel = haScope ? [ha.selectionStart, ha.selectionEnd] : null;
          if (haScope) heroDraftFocus.add(`${kind}:${id}|${haScope}`);
          main.innerHTML = `<div class="pagebar">${backBtn(parent ? `item:${parent.kind}:${parent.id}` : pg.section, parent ? parent.name : sectionName)}${crumbBar}</div>`
            + (pg.reading ? `<p class="muted small reading">Reading this link on Pinakes… versions and tags appear in a moment.</p>` : '')
            + (pg.pending && !phoneArtist ? `<p class="muted small reading" role="status"><span class="spin"></span> Getting the songs and albums${pg.plays_from && pg.plays_from.service ? ` from ${esc(SERVICE_NAMES[pg.plays_from.service] || pg.plays_from.service)}` : ''}…</p>` : '')
            + `<div class="hero item-hero"><div class="art ${pg.image ? (kind === 'artist' ? 'round ' : '') : 'placeholder '}monogram" style="background:linear-gradient(135deg, hsl(${hue(state.itemTitle)} 35% 34%), hsl(${hue(state.itemTitle)} 35% 20%));border-radius:${kind === 'artist' ? '50%' : '12px'}"><span aria-hidden="true">${esc(initials(state.itemTitle))}</span>${pg.image ? heroImg(pg.image, kind === 'artist') : ''}${heroBadge}</div><div><div class="eyebrow">${esc(eyebrow)}</div><h1>${esc(state.itemTitle)}</h1><p class="sub">${by}</p>${alsoLine}<div class="htags" id="htags" data-for="${esc(htKey)}"${!(tagGroups.length || ht.note || (ht.suggested && ht.suggested.length)) ? ' hidden' : ''}></div>
              <div class="actions" style="margin-top:12px"><button class="btn primary" id="iplay">${icon('play')} Play</button>${kind !== 'song' && !oneSong ? `<button class="btn" id="ishuffle">${icon('shuffle')} Shuffle</button>` : ''}<button class="btn hero-zone" id="izone" aria-label="Play on…" title="Play on…">${icon('zone')}<span class="lbl"> Play on…</span></button><button class="btn icon-only ${fav ? 'on' : ''}" id="ifav" aria-pressed="${!!fav}" title="${fav ? 'Remove from Bookmarks' : 'Add to Bookmarks'}" aria-label="${esc(heartWords(!!fav, state.itemTitle))}" ${favKey || target.uri || target.track_id != null || target.album_id != null || target.artist_id != null ? '' : 'disabled'}>${icon(fav ? 'bookmark-fill' : 'bookmark')}</button><button aria-haspopup="menu" aria-expanded="false" class="btn ghost" id="imore" title="More">${icon('more')}</button>${alsoIcons}</div>
              ${myReview !== undefined ? reviewRow(myReview) : ''}
              <div class="hmatch-slot" id="hmatch"></div>
              </div></div>`
            + (aboutTop ? aboutTopHtml(pg) : '')
            + (kind === 'song' ? (pg.unavailable ? (() => { const ext = webUrl(pg.link || pg.uri); const extLabel = ext ? (() => { try { return siteName(new URL(ext).hostname); } catch { return ''; } })() : (pg.source_id !== 'global' ? pg.source : ''); return `<div class="notice" id="iunavail" role="status"><span>${esc(pg.unavailable)}</span>${ext ? ` <a class="btn sm lineact" href="${esc(ext)}" target="_blank" rel="noopener">${icon('external')} Open${extLabel ? ` on ${esc(extLabel)}` : ''}</a>` : ''}</div>`; })() : '') : `<section class="section" id="isongs"><div class="section-head"><h3>${songsTitle}</h3><span class="muted small">${esc(songsInfo)}</span></div>${songs.length ? songRows(songs, { showAlbum: kind !== 'album', covers: kind !== 'album', ...(kind === 'artist' ? { numbers: 'index', pageArtist: { name: pg.title, id: pg.id } } : {}), ...(kind === 'album' ? { listClass: 'nums', oneArtist: songs.length > 1 && songs.every((t) => (t.artist || '') === (songs[0].artist || '')) && !!songs[0].artist } : {}) }) : pg.unavailable ? empty(`${esc(pg.unavailable)}${pg.link ? ` <a href="${esc(webUrl(pg.link))}" target="_blank" rel="noopener">Open on ${esc(pg.source)}</a>` : ''}`) : phoneArtist ? noTopSongs() : empty(pg.connect.length ? `Not on your services · ${connectLink(pg.connect)}` : 'No connected service lists songs for this yet.')}</section>`)
            + (kind === 'song' && pg.albums.length ? `<section class="section" id="ialbums"><div class="section-head"><h3>On the album</h3><span class="muted small">${pg.albums.length}</span></div>${itemRowList(pg.albums)}</section>` : '')
            // An artist's releases: Albums, EPs & singles, Other releases (each with View all), or
            // what the list is when it isn't there: loading, an error with Try again, nothing found
            + (kind === 'artist' ? `<div id="ialbums" class="relsecs">${relStatus(pg, (state.viewArg.tries || 0) >= 12)}${pg.albums.length ? relSections(pg) : pg.pending ? `<section class="section"><div class="section-head"><h3>Releases</h3></div>${relSkeleton()}</section>` : pg.catalogue && pg.catalogue.error ? '' : `<section class="section"><div class="section-head"><h3>Releases</h3></div><p class="muted small relempty">No releases found on your services yet.</p></section>`}</div>` : '')
            + '<div id="iconcerts-slot"></div>'
            + (kind === 'song' && pg.versions.length ? `<section class="section" id="iversions"><div class="section-head"><h3>Versions</h3><span class="muted small">other recordings: live, remastered, edits</span></div><div class="list compact">${pg.versions.map((v, k) => { const [vName, ...vRest] = String(v.label || '').split(' · '); return `<div class="list-row${v.page ? ' clickable' : ''}"${v.page ? ` data-vrow="${k}" tabindex="-1"` : ''}>${svcBadge(v.source === 'library' ? 'library' : v.source)}<div class="grow"><div class="name">${v.page ? `<a class="lnk" data-vpage="${k}"${hrefAttr(pathFor('item', { kind, id: v.page }))}>${esc(vName)}</a>` : esc(vName)}</div><div class="sub">${esc(vRest.join(' · '))}</div></div><button class="icon-btn" data-vplay="${k}" title="Play this version" aria-label="${esc(vName ? `Play ${vName}` : 'Play this version')}">${icon('play')}</button></div>`; }).join('')}</div></section>` : '')
            + '<div id="isimilar-slot"></div>'
            + '<div id="icollections-slot"></div>'
            + (commentUri && can('owner_music') ? `<section class="section" id="icomments" data-curi="${esc(commentUri)}"><div class="section-head"><h3>Comments</h3></div><div class="comments-body"><div class="skeleton" style="height:48px"></div></div></section>` : '')
            + (aboutTop ? aboutDetailsHtml(pg) : aboutHtml(pg));
          $('[data-back]', main).onclick = () => goBack(pg.section);
          if (oldColls) { const s = $('#icollections-slot', main); if (s) s.replaceWith(oldColls); }
          if (oldConcerts) { const s = $('#iconcerts-slot', main); if (s) s.replaceWith(oldConcerts); }
          // The article's opening is clamped to a few lines; More shows it all. Whether it is cut off
          // is measured again when its width or the text size changes (zoom, rotation, a late font)
          const bindBlurb = (open = false) => { const bl = $('#iblurb', main); const bm = $('#iblurbmore', main);
            if (bl && bm) {
              const sync = () => { if (bl.classList.contains('clamp')) bm.hidden = !(bl.scrollHeight > bl.clientHeight + 2); };
              const setOpen = (on) => { bl.classList.toggle('clamp', !on); bm.textContent = on ? 'Less' : 'More'; bm.setAttribute('aria-expanded', String(on)); };
              bm.onclick = () => setOpen(bl.classList.contains('clamp'));
              if (open) { sync(); if (!bm.hidden) setOpen(true); } else sync();
              if (window.ResizeObserver) new ResizeObserver(sync).observe(bl);
            } };
          bindBlurb(wasBlurbOpen);
          // One way back: on wide screens the breadcrumb stands in for Back when Back goes to a crumb
          { const bk = $('.pagebar > [data-back]', main);
            const same = bk && $$('[data-crumb-id]', main).find((c) => bk.textContent.trim().endsWith(c.textContent.trim()));
            if (same) { bk.classList.add('dupback'); same.dataset.asBack = '1'; }
            // Back to a page with this page's name (a song from its album of the same name) says Back
            if (bk && bk.textContent.trim() === String(pg.title || '').trim()) bk.lastChild.textContent = ' Back'; }
          const ig = $('#iglobal'); if (ig) ig.onclick = inAppClick(() => setView('item', { kind, id: idOf(pg.song_uri) }));
          if ($('#isongs')) { bindSongRows($('#isongs'), songs, { plays_from: pf, fallback }); enableSelect($('#isongs'), songs, { plays_from: pf, fallback }); }
          if (kind === 'artist') {
            bindRelSections($('#ialbums'), pg, id); bindRelRetry();
            const sr = $('[data-songsretry]', main); if (sr) sr.onclick = () => retryPage(() => { state.viewArg.tries = 0; state.viewArg.aboutTries = 0; state.viewArg.refresh = 1; render(); return latestDraw(navGen); }, () => $('[data-songsretry]', main) || $('#iplay', main), sr);
          }
          else if (kind === 'song' && pg.albums.length) bindItemTiles($('#ialbums'), pg.albums, 'album');
          // Related items and concerts come after the page (each outside call has a time budget)
          api('GET', `/item/${kind}/${encodeURIComponent(pg.id || id)}/extras`).then((ex) => {
            if (!live()) return;
            pg.related = ex.related || []; pg.concerts = ex.concerts || [];
            // Similar (TASK-pinakes-social-ux A3): the library's own first (shared genres, then the
            // same artist; playable), Last.fm's similar artists on an artist page, then what people
            // tagged alike on Pubky. One section; each part only when it has something.
            const ss = $('#isimilar-slot'); if (ss) (async () => {
              let fm = null;
              if (kind === 'artist' && target.artist_id != null) { try { fm = await api('GET', `/library/artists/${target.artist_id}/similar`); } catch { fm = null; } }
              if (!live() || !ss.isConnected) return;
              const mine = ex.similar || []; const fmArtists = (fm && fm.artists) || [];
              const mineSongs = kind === 'song' ? mine.map((h) => ({ ...h, artist: h.subtitle })) : [];
              const mineTiles = kind === 'song' ? [] : mine.map((h) => ({ ...h, year: h.subtitle || h.year || '' }));
              const part = (label, body, id) => `<div class="simpart" id="${id}"><h4 class="simhead muted small">${label}</h4>${body}</div>`;
              // Tagged alike on Pubky: music only, by the item's own kind (a coin, a paper, a place or a
              // game tagged alike isn't similar music); drawn and bound from this one list
              const rel = pg.related.filter((it) => SIMILAR_KINDS.includes(it.kind));
              const parts = [
                mine.length ? part('In your library', kind === 'song' ? songRows(mineSongs, { showAlbum: true, covers: true }) : itemTileGrid(mineTiles, kind), 'isimlib') : '',
                fmArtists.length ? part('From Last.fm', `<div class="chips">${fmArtists.map((a) => a.library_artist_id != null ? `<button class="chip" data-simlib="${a.library_artist_id}">${esc(a.name)}</button>` : `<button class="chip" data-simq="${esc(a.name)}" title="Not in your library: search">${esc(a.name)}</button>`).join('')}</div>`, 'isimfm') : '',
                rel.length ? part('Tagged alike on Pubky', itemTileGrid(rel.map(asTile), 'album'), 'irelated') : '',
              ].filter(Boolean);
              if (!parts.length) { ss.remove(); return; }
              ss.outerHTML = `<section class="section" id="isimilar"><div class="section-head"><h3>Similar</h3></div>${parts.join('')}</section>`;
              const lib = $('#isimlib', main);
              if (lib && kind === 'song') bindSongRows(lib, mineSongs, {}); else if (lib) bindItemTiles(lib, mineTiles, kind);
              $$('[data-simlib]', main).forEach((b) => b.onclick = () => setView('item', { kind: 'artist', id: 'lib-' + b.dataset.simlib }));
              $$('[data-simq]', main).forEach((b) => b.onclick = () => { search.value = b.dataset.simq; runSearch(); });
              if (rel.length) bindDiscoverTiles($('#irelated', main), rel);
            })();
            // In collections (TASK-in-collections-client): the public collections on Pubky holding this
            // item, from Pinakes; the count, the first few (yours first, marked), each opening the
            // collection. No row while Pinakes doesn't list them, or nothing holds it. Bookmarks stay
            // private: the heart above is only your own, never a count of other people's
            const replaceExtra = (el, secId, html, bindFn, focusMatch = null) => {
              if (!el) return;
              const active = document.activeElement;
              const had = el.contains(active);
              const pick = had && focusMatch ? focusMatch(active) : null;
              if (!html) {
                el.remove();
                if (had && lostFocus()) {
                  const to = $('#imore', main) || $('[data-back]', main);
                  if (to) to.focus({ preventScroll: true });
                  else focusPage();
                }
                return;
              }
              const back = had ? keepPlace(true) : null;
              el.outerHTML = html;
              if (bindFn) bindFn();
              if (back) back();
              if (had && lostFocus()) {
                const sec = $(`#${secId}`, main);
                const to = (sec && pick && pick(sec)) || (sec && $('button, a[href], [tabindex]:not([tabindex="-1"])', sec)) || $('#imore', main) || $('[data-back]', main);
                if (to) to.focus({ preventScroll: true });
                else focusPage();
              }
            };
            const cl = $('#icollections-slot, #icollections', main);
            if (cl) {
              const ic = ex.collections;
              const nameOf = (c) => c.name || `Collection by ${authorName(c.author)}`;
              const nameHtml = (c) => (c.name ? esc(c.name) : `Collection by ${authorKey(c.author)}`);
              const collKey = (c) => `${c.author || ''}/${c.id || ''}`;
              const html = ic && ic.count && ic.items.length
                ? `<section class="section" id="icollections"><div class="section-head"><h3>In collections</h3><span class="muted small">${fmtCount(ic.count)} public ${ic.count === 1 ? 'collection' : 'collections'} on Pubky</span></div><div class="list compact">${ic.items.map((c, k) => `<div class="list-row clickable" data-icoll="${k}" data-icoll-key="${esc(collKey(c))}" tabindex="0" role="link"><div class="avatar" style="background:hsl(${hue(nameOf(c))} 35% 28%)">${icon('playlist')}</div><div class="grow"><div class="name">${c.mine && isOwner() ? `<span class="icoll-name">${nameHtml(c)}</span> <span class="pill ok">Yours</span>` : nameHtml(c)}</div><div class="sub">${c.mine && isOwner() ? 'your collection' : `by <span class="nowrap">${authorKey(c.author)}</span>`}</div></div>${icon('chevron', 'ic right')}</div>`).join('')}</div>${ic.count > ic.items.length ? `<p class="muted small icoll-more">and ${fmtCount(ic.count - ic.items.length)} more</p>` : ''}</section>`
                : '';
              replaceExtra(cl, 'icollections', html, () => {
                $$('[data-icoll]', main).forEach((r) => r.onclick = () => { const c = ic.items[Number(r.dataset.icoll)]; setView('shared', { user: c.author, id: c.id }); });
                fillAuthorNames($('#icollections', main));
              }, (a) => {
                const r = a.closest('[data-icoll]'); if (!r) return null;
                const key = r.dataset.icollKey; const idx = Number(r.dataset.icoll);
                return (sec) => { const rows = $$('[data-icoll]', sec); return rows.find((x) => x.dataset.icollKey === key) || rows[Math.min(idx, rows.length - 1)] || null; };
              });
            }
            const cs = $('#iconcerts-slot, #iconcerts', main);
            if (cs) {
              const concertKey = (c) => c.page || c.uri || `${itemName(c)}|${c.description || ''}|${c.site || ''}`;
              const html = pg.concerts && pg.concerts.length
                ? `<section class="section" id="iconcerts"><div class="section-head"><h3>Upcoming concerts</h3></div><div class="list">${pg.concerts.map((c, k) => `<div class="list-row clickable" data-iconcert="${k}" data-iconcert-key="${esc(concertKey(c))}" tabindex="0" role="link"><div class="grow"><div class="name">${esc(itemName(c))}</div><div class="sub">${esc([c.description, c.site].filter(Boolean).join(' · '))}</div></div>${icon('external')}</div>`).join('')}</div></section>`
                : '';
              replaceExtra(cs, 'iconcerts', html, () => {
                $$('[data-iconcert]', main).forEach((r) => r.onclick = () => { const c = pg.concerts[Number(r.dataset.iconcert)]; openWeb(c.page || c.uri); });
              }, (a) => {
                const r = a.closest('[data-iconcert]'); if (!r) return null;
                const key = r.dataset.iconcertKey; const idx = Number(r.dataset.iconcert);
                return (sec) => { const rows = $$('[data-iconcert]', sec); return rows.find((x) => x.dataset.iconcertKey === key) || rows[Math.min(idx, rows.length - 1)] || null; };
              });
            }
          }).catch(() => { /* extras are a bonus */ });
          const showHeroTags = offers('tags') || offers('discover') || offers('home') || offers('suggested-tags');
          if (showHeroTags) {
            drawHeroTags(ht);
            if (haScope && haSel) {
              const ni = $(`#htags input[data-htag-add="${haScope}"]`);
              if (ni && document.activeElement === ni && haSel[0] != null) try { ni.setSelectionRange(haSel[0], haSel[1]); } catch { /* unsupported input */ }
            }
          }
          if (initSugg === null && showHeroTags && suggTarget && offers('suggested-tags')) {
            api('GET', `/tags/suggested?${refQs(suggTarget)}`).then((r) => {
              if (!live() || !r) return;
              const gotTags = Array.isArray(r.tags) ? r.tags : [];
              const gotCredits = Array.isArray(r.credits) ? r.credits : [];
              if (!gotTags.length && !gotCredits.length) return;
              ht.suggested = gotTags;
              pg.suggested_tags = ht.suggested;
              if (gotCredits.length || ht.suggested.some((t) => t && t.credit)) {
                if (gotCredits.length && !pg.suggested_credits) pg.suggested_credits = gotCredits;
                const det = $('#idetails', main); const ab = $('#iabout', main);
                if (aboutTop && det) { detailsOpen = det.open; det.outerHTML = aboutDetailsHtml(pg); }
                else if (ab) {
                  const blurbOpen = !!$('#iblurbmore', main) && !$('#iblurb', main).classList.contains('clamp');
                  ab.outerHTML = aboutHtml(pg);
                  bindBlurb(blurbOpen);
                }
              }
              if (ht.suggested.length) drawHeroTags(ht);
            }).catch(() => {});
          }
          // One group's ask of Pubky; the group's Try again (Pubky tags didn't load) asks again with it
          // and spins until the answer is drawn. The ask on its way is the group's (g.pubAsking): a Try
          // again drawn meanwhile (the other group's answer) spins with it and asks nothing more. An answer
          // held while a typed tag is sent settles when it is drawn (drawHeroTags)
          const askPub = (g) => {
            const was = g.pub; const at = heroPub.by; const ask = ++heroPubAsk;
            const asking = api('GET', `/discover/uri?${refQs(g.ref)}`).then((r) => ({ state: 'ok', tags: r.tags || [], faces: r.faces || {} }))
              // No contact for Pubky (412) or no identity (422): nothing to show, not a failure
              .catch((e) => ({ state: [404, 412, 422].includes(e.status) ? 'none' : 'error', tags: [], faces: {}, unknown: e.status === 422 }))
              .then((p) => {
                if (g.pubAsking === asking) g.pubAsking = null;
                // A failed ask (network, 5xx) keeps what was kept and shows it: the tags drawn from it stay as they
                // are (the area doesn't collapse to an error under a thumb, and the next redraw stands it in), or
                // a newer one kept meanwhile (another redraw's ask) is drawn instead; a newer "no identity" kept
                // meanwhile (p null) draws as that answer, nothing, not the older tags shown
                if (p.state === 'error') { const k = at.get(pubKey(g)); if (k && k.p) p = { ...k.p, kept: true }; else if (k) p = { state: 'none', tags: [], faces: {}, unknown: true }; else if (was.kept) return; } else {
                  // Kept for this page's next redraw: an answer ("no identity" drops it), when newer than the one kept
                  const had = at.get(pubKey(g));
                  if (!had || had.ask < ask) at.set(pubKey(g), { ask, p: p.state === 'ok' || (p.state === 'none' && !p.unknown) ? p : null });
                }
                g.pub = p;
                // The same as the kept one already drawn: nothing to draw again
                if (was.kept && JSON.stringify([was.state, was.tags, was.faces, !!was.unknown]) === JSON.stringify([p.state, p.tags, p.faces, !!p.unknown])) return;
                // A library item with no identity, seen without own tags (a listener, or GET /tags failed)
                if (p.unknown && g.scope === 'song' && localRef && !g.own) { if (!g.unread) ht.groups = ht.groups.filter((x) => x !== g); unmatched(); }
                return drawHeroTags(ht);
              });
            g.pubAsking = asking;
            return asking;
          };
          ht.askPub = askPub;
          for (const g of tagGroups) if (g.pub.state === 'loading' || g.pub.kept) askPub(g);
          if (myReview !== undefined) {
            bindReviewRow(target, myReview, reviewRead);
            if (wasNotesOpen) {
              const nb = $('#notes', main); const nm = $('#notesmore', main);
              // (under an open notes box, which hides them, they come back open too)
              if (nb && nm && (!nm.hidden || nb.hidden)) { nb.classList.remove('clamp'); nm.textContent = 'Less'; nm.setAttribute('aria-expanded', 'true'); }
            }
          }
          $$('[data-view="sources"]', main).forEach((a) => a.onclick = inAppClick(() => openConnect(a)));
          const ia = $('#iartist'); if (ia) ia.onclick = inAppClick(() => setView('item', { kind: 'artist', id: pg.artist.id }));
          if (creditTrack != null) hydrateArtistCredits($('.item-hero', main) || main);
          const iq = $('#iartistq'); if (iq) iq.onclick = inAppClick(() => { search.value = pg.artist.name; setView('search', { q: pg.artist.name, in: 'everywhere' }); });
          const ial = $('#ialbum'); if (ial) ial.onclick = inAppClick(() => setView('item', { kind: 'album', id: pg.album.id }));
          const playAll = (shuffle, how = 'replace', anchorEl) => { if (pg.unavailable) return toast(pg.unavailable, 'error'); if (!songs.length) return discoverPlay({ uri: pg.uri || '', page: pg.open_on[0] ? pg.open_on[0].url : pg.uri, title: pg.title, artist: fallback.artist, image: pg.image }, null, anchorEl, how === 'replace' ? { shuffle, how } : { how }); return playSongs(songs, 0, how, pf, anchorEl, fallback, how === 'replace' ? { shuffle } : {}); };
          $('#iplay').onclick = (e) => playAll(false, 'replace', e.currentTarget);
          if (!pg.unavailable) stickyHead(state.itemTitle, (el) => playAll(false, 'replace', el));
          const sh = $('#ishuffle'); if (sh) sh.onclick = (e) => playAll(true, 'replace', e.currentTarget);
          // Nothing here plays (the archive restricts the item): Play and Shuffle say why, off
          if (pg.unavailable) for (const b of [$('#iplay'), sh]) if (b) { b.disabled = true; b.title = pg.unavailable; }
          $('#izone').onclick = (e) => { const iz = e.currentTarget; playOnMenu(iz, () => (pg.unavailable ? null : playAll(false, 'replace', iz))); };
          $('#ifav').onclick = async () => {
            // A file not matched yet: "Which song is this?" first, then the heart
            // As it is now (the page stays on screen while it is drawn again): a second press undoes the first
            try {
              const cur = isFav();
              const meta = favMeta({ title: pg.title, artist: pg.artist && pg.artist.name, image: pg.image, kind, site: pg.source || pg.source_id });
              let ok;
              if (cur && (target.album_id != null || target.artist_id != null)) {
                const localFaved = isRefFaved(target);
                const ownMbidUri = localFaved
                  ? (target.album_id != null && favAlbumMbids.get(Number(target.album_id))
                      ? `https://musicbrainz.org/release/${favAlbumMbids.get(Number(target.album_id))}`
                      : target.artist_id != null && favArtistMbids.get(Number(target.artist_id))
                        ? `https://musicbrainz.org/artist/${favArtistMbids.get(Number(target.artist_id))}`
                        : null)
                  : null;
                const extraUris = favCanonKeys().filter((k) => state.favUris && state.favUris.has(k) && k !== ownMbidUri);
                const refs = [...(localFaved ? [target] : []), ...extraUris.map((uri) => ({ uri }))];
                ok = refs.length > 1
                  ? await removeFavourites(refs, true, false, meta)
                  : await setFavourite(refs[0] || target, false, true, false, meta);
              } else if (cur && target.track_id != null) {
                const grpRefs = trackFavRefs(null, target.track_id) || [];
                const extraUris = favCanonKeys().filter((k) => state.favUris && state.favUris.has(k));
                const hasDirectTrack = !grpRefs.length && state.favUris && state.favUris.has(`track:${target.track_id}`);
                const refs = [...grpRefs, ...extraUris.map((uri) => ({ uri })), ...(hasDirectTrack ? [target] : [])];
                ok = refs.length > 1
                  ? await removeFavourites(refs, true, false, meta)
                  : await setFavourite(refs[0] || target, false, true, false, meta);
              } else {
                const favRef = cur && target.track_id == null
                  ? (() => {
                      const hit = favCanonKeys().find((k) => state.favUris && state.favUris.has(k));
                      return hit ? { uri: hit } : target;
                    })()
                  : target;
                ok = await setFavourite(favRef, !cur, true, false, meta);
              }
              if (!ok) return;
              // (saved for this item; another page opened meanwhile keeps its own heart)
              if (state.view !== 'item' || state.viewArg.kind !== kind || state.viewArg.id !== id) return;
              const b = $('#ifav', main); if (b) setHeart(b, isFav(), state.itemTitle);
              render();
            } catch (er) { toast(er.message, 'error'); }
          };
          const podFeed = pf && pf.service === 'podcasts' ? (pg.feed_url || pf.url || (pf.id && pf.id.startsWith('feed:') ? pf.id : null)) : null;
          const podShowId = pf && pf.service === 'podcasts' ? (pg.feed_id || (pf.id && pf.id.startsWith('feed:') ? pf.id : podFeed ? 'feed:' + b64u(podFeed) : null)) : null;
          const extra = [
            ...(commentUri ? [{ label: 'Post about this…', icon: 'notes', run: () => postAbout(commentUri, pg.title) }] : []),
            ...(podShowId ? [{ label: 'Open podcast show page', icon: 'compass', run: () => setView('podcast', { id: podShowId, ...(pg.feed_url ? { feed: pg.feed_url } : {}) }) }] : []),
            ...(podFeed && !pg.subscribed ? [{ label: 'Subscribe to podcast', icon: 'plus', run: async () => { try { await api('POST', '/podcasts/subscriptions', { feed: podFeed }); homeCache.clear(); toast(`Subscribed to ${pg.title}`); if (state.view === 'item' && state.viewArg.kind === kind && state.viewArg.id === id) render(); } catch (er) { toast(er.message, 'error'); } } }] : []),
            ...(pf && pf.service === 'podcasts' && pg.subscribed && pg.feed_id ? [{ label: 'Unsubscribe from podcast', icon: 'close', run: async () => { try { await api('DELETE', `/podcasts/subscriptions/${encodeURIComponent(pg.feed_id)}`); homeCache.clear(); toast('Unsubscribed'); if (state.view !== 'item' || state.viewArg.kind !== kind || state.viewArg.id !== id) return; if (pg.feed_url) setView('podcast', { id: 'feed:' + b64u(pg.feed_url) }, 'replace'); else render(); } catch (er) { toast(er.message, 'error'); } } }] : []),
          ];
          const im = $('#imore');
          const imOpts = () => ({ kind, target, title: pg.title, songs, noPlay: !!pg.unavailable, playNone: phoneArtist && !songs.length ? (how, b) => playAll(false, how, b) : null, plays_from: pf, svcDl: kind !== 'artist' ? svcRefOf(pg.uri) || svcRefOf(pg.link) || (phoneMode() && pf && pf.service === 'podcasts' ? { svc: 'podcasts', id: pg.feed_id || pf.id } : null) : null, dl: kind === 'album' && /^lib-\d+$/.test(String(pg.id || id)) ? { kind: 'album', id: String(pg.id || id).slice(4), sub: pg.artist && pg.artist.name, songs: (songs || []).length } : null, fallback, artistId: pg.artist && pg.artist.id, artistName: pg.artist && pg.artist.name, credits: kind === 'song' ? artistCredits({ track_id: target.track_id, artists: Array.isArray(pg.artists) ? pg.artists : songs[0] && Array.isArray(songs[0].artists) ? songs[0].artists : undefined, artist: pg.artist && pg.artist.name, artist_id: pg.artist && pg.artist.id }) : null, albumId: kind === 'album' ? null : pg.album && pg.album.id, openOn: pg.open_on, alsoHere: iconAlso ? alsoHere.map(({ v, k }) => ({ label: instName(v), svc: alsoSvc(v), k })) : [], switchTo: (k) => setView('item', { kind, id: pg.also_on[k].page }), path: pathFor('item', { kind, id: pg.id || id }), uri: pg.uri, extra });
          im._itemMenuOpts = imOpts;
          im.onclick = (e) => itemMenu(e.currentTarget, imOpts());
          // (`name`: the version's own, for "Starting…")
          const playVersion = async (v, b, name, o = {}) => {
            if (v.source === 'library') {
              if (v.uri && v.uri.startsWith('track:')) {
                { const z = onBrowser(o) ? BROWSER : zoneOf(o); const a = ownAsk(o, z); if (a !== o.ask) o = { ...o, ask: a || askQueue(z) }; }
                if (!o.turn) { if (!isBrowser()) return withTurn(state.zone, o, (o2) => playVersion(v, b, name, o2)); o = { ...o, turn: hereTurn() }; }
                const rw = readWait(zoneOf(o), name || pg.title || '', o.turn && o.turn.signal);
                try {
                  const [t] = await readTracks([v.uri.slice(6)], rw.signal || (o.turn && o.turn.signal), rw.read, true);
                  if (!t || t.id == null) {
                    if (!overtaken(o.ask)) toast('This song isn’t in the library any more', 'error');
                    return false;
                  }
                  if (!overtaken(o.ask)) rw.keep();
                  return await playTracks([t], true, 'end', o);
                } catch (er) {
                  if ((!er || er.name !== 'AbortError') && !overtaken(o.ask)) toast(er.message, 'error');
                  return false;
                } finally {
                  rw.drop();
                }
              }
              return setView('item', { kind: 'album', id: 'lib-' + v.id });
            }
            if (v.uri) return playSourceItems([qOf({ uri: v.uri, title: pg.title }, fallback)], true);
            if (ytOf(v.url)) return playSourceItems([qOf({ uri: `youtube:video:${ytOf(v.url)}`, title: pg.title }, fallback)], true);
            return discoverPlay({ uri: v.url, page: v.url, title: pg.title, artist: fallback.artist }, null, b);
          };
          $$('[data-vplay]', main).forEach((b) => b.onclick = () => { const v = pg.versions[Number(b.dataset.vplay)]; return playVersion(v, b, (v.label || '').split(' · ')[0]); });
          $$('[data-aplay]', main).forEach((b) => b.onclick = () => playVersion(pg.also_on[Number(b.dataset.aplay)], b));
          // Play from another of the album's sources: its songs, and the page marks it
          $$('[data-avail]', main).forEach((b) => b.onclick = () => { const v = pg.joined[Number(b.dataset.avail)];
            return readAndPlay(pg.title || '', (signal) => api('GET', `/item/${kind}/${encodeURIComponent(pg.id || id)}?from=${encodeURIComponent(v.source)}`, undefined, signal ? { signal } : {}), (np, ask, turn, gen2) => {
              if (!np || !np.plays_from || np.plays_from.service !== v.source || !np.songs || !np.songs.length) { toast(`Could not load songs from ${instName(v)}`, 'error'); return false; }
              if (live()) { state.itemPrefetch = { kind, id: String(id), from: v.source, pg: np }; state.viewArg.from = v.source; render(); }
              return playSongs(np.songs, 0, 'replace', np.plays_from, b, fallback, { ask, gen: gen2, ...(turn ? { turn } : {}) });
            }); });
          $$('[data-also]', main).forEach((a) => a.onclick = () => setView('item', { kind, id: pg.also_on[Number(a.dataset.also)].page }));
          const smore = $('[data-srcmore]', main); if (smore) smore.onclick = () => { const had = document.activeElement === smore; const wrap = smore.closest('.srcmore-wrap'); const rest = (wrap || smore).nextElementSibling; const dot = wrap && smore.previousElementSibling; rest.hidden = false; if (dot && rest.firstElementChild) { const pair = document.createElement('span'); pair.className = 'srcmore-wrap'; rest.firstElementChild.before(pair); pair.append(dot, pair.nextElementSibling); } if (wrap) wrap.remove(); else smore.remove(); if (!had) return; const first = [...$$('a[href], button', rest), ...$$('#iglobal, #htags button, .actions button', main)].find((el) => shown(el) && !el.disabled); if (first) first.focus({ preventScroll: !keyedLast }); };
          $$('[data-vpage]', main).forEach((a) => a.onclick = inAppClick(() => setView('item', { kind, id: pg.versions[Number(a.dataset.vpage)].page })));
          // (the keyboard's way is the row's link; words selected in the row don't open it)
          $$('[data-vrow]', main).forEach((r) => r.onclick = (e) => { const s = getSelection(); if (e.target.closest('button, a') || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (String(s) && (r.contains(s.anchorNode) || r.contains(s.focusNode)))) return; setView('item', { kind, id: pg.versions[Number(r.dataset.vrow)].page }); });
          const csec = $('#icomments'); if (csec) mountComments(csec);
          state.drawnPage = pageKey; if (place) place();
          // Not while someone types a comment: the render would take the box away under them
          if (pg.reading || pg.pending) { const tries = (state.viewArg.tries || 0) + 1; const again = () => { if (!live()) return; if (commentTyping()) { setTimeout(again, 3000); return; } state.viewArg.tries = tries; render(); }; if (tries <= 12) setTimeout(again, pg.reading ? 4000 : 3000); }
          // About from open sources comes in the background: ask for the page again and redraw only
          // About and the portrait in place (the page stays put: scroll, focus, a half-typed tag).
          // When it brings other sources ("Also on"), the page is drawn once more at the end.
          else if (pg.about_pending && (state.viewArg.aboutTries || 0) < 24) {
            // The newest render only: Retry and the pending redraws draw this page again meanwhile
            const here = () => live();
            const poll = (tries) => setTimeout(async () => {
              if (!here()) return;
              let np; try { np = await api('GET', `/item/${kind}/${encodeURIComponent(id)}${from ? `?${from}` : ''}`); } catch { return; }
              if (!here()) return;
              const sources = (p) => JSON.stringify([p.plays_from && p.plays_from.service, p.total_ms, (p.also_on || []).map((v) => v.url), (p.open_on || []).map((v) => v.url), (p.joined || []).map((v) => `${v.source}:${v.page}:${v.label}`), (p.albums || []).map((v) => v.id), (p.songs || []).map((s) => s.id || s.uri || s.track_id || s.title)]);
              if (sources(np) !== sources(pg)) { state.viewArg.aboutTries = (state.viewArg.aboutTries || 0) + tries; const redraw = () => { if (!here()) return; if (commentTyping()) { setTimeout(redraw, 3000); return; } render(); }; redraw(); return; }
              if (np.about_pending) { if (tries < 12 && (state.viewArg.aboutTries || 0) + tries < 24) poll(tries + 1); return; }
              if (isListener()) np.about = (np.about || []).filter((f) => f.label !== 'File');
              // With an article now: the top part in place and Details at the foot; else About whole, as drawn
              const sec = $('#iabout', main); const got = { ...np, about: np.about || [] };
              const blurbOpen = !!$('#iblurbmore', main) && !$('#iblurb', main).classList.contains('clamp');
              if (sec) {
                if (got.about_text && got.about_text.text) {
                  // The music first: the top part goes under the hero (About was at the foot while pending)
                  sec.remove(); const old = $('#idetails', main); if (old) { detailsOpen = old.open; old.remove(); }
                  const hero = $('.hero', main); if (hero) hero.insertAdjacentHTML('afterend', aboutTopHtml(got)); else main.insertAdjacentHTML('afterbegin', aboutTopHtml(got));
                  main.insertAdjacentHTML('beforeend', aboutDetailsHtml(got));
                } else sec.outerHTML = aboutHtml(got);
                bindBlurb(blurbOpen);
              }
              const ph = np.image && !pg.image && $('.hero .art.placeholder', main);
              // The picture goes over the monogram (and under the source badge), so one that fails to load leaves the monogram
              if (ph) { ph.classList.remove('placeholder'); if (kind === 'artist') ph.classList.add('round'); ph.firstElementChild.insertAdjacentHTML('afterend', heroImg(np.image, kind === 'artist')); }
              Object.assign(pg, { about: np.about, blurb: np.blurb, about_text: np.about_text, image_credit: np.image_credit, image: np.image || pg.image, about_pending: false });
            }, 3000);
            poll(1);
          }
          break;
        }
