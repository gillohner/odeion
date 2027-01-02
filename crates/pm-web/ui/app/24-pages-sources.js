        case 'sources': {
          const arg = state.viewArg && state.viewArg.source ? { tab: 'services', source: state.viewArg.source } : { tab: 'services' };
          return setView('settings', arg, 'replace');
        }
        case 'source-artist': {
          const gen = navGen;
          loading();
          const { source, id } = state.viewArg;
          const a = await api('GET', `/sources/${encodeURIComponent(source)}/artists/${encodeURIComponent(id)}`);
          if (gen !== navGen || state.view !== 'source-artist' || !state.viewArg || state.viewArg.source !== source || state.viewArg.id !== id) return;
          main.innerHTML = backBtn('search', 'Back') + `<div class="artist-hero"><div class="portrait" style="background:hsl(${hue(a.name)} 35% 28%)"><span aria-hidden="true">${esc(initials(a.name))}</span>${a.image ? `<img src="${esc(imgSrc(a.image))}" alt="" data-err="remove">` : ''}</div><div class="grow"><div class="page-head"><div><div class="eyebrow">Artist · ${esc(source.toUpperCase())}</div><h1>${esc(a.name)}</h1><div class="muted">${countOf(a.albums.length, 'albums')}${webUrl(a.url) ? ` · <a href="${esc(webUrl(a.url))}" target="_blank" rel="noopener">open</a>` : ''}${a.library_artist_id ? ` · <button class="link" data-artist="${a.library_artist_id}">in your library</button>` : ''}</div></div></div></div></div>` + (a.albums.length ? `<div class="grid">${a.albums.map((h) => `<button class="tile" data-sitem="${esc(h.id)}" title="${esc(h.title)}"><div class="art">${h.image ? `<img loading="lazy" alt="" src="${esc(imgSrc(h.image))}">` : ''}${coverBadge(source, true)}${h.library_album_id ? '<span class="src-badge lib">in library</span>' : ''}</div><div class="t">${esc(h.title)}</div><div class="a">${esc([h.year].filter(Boolean).join(' · '))}</div>${coverFrom(source)}</button>`).join('')}</div>` : '<p class="muted">No albums listed.</p>');
          $$('[data-sitem]', main).forEach((b) => b.onclick = () => setView('source-item', { source, id: b.dataset.sitem }));
          $$('[data-artist]', main).forEach((b) => b.onclick = () => setView('artist', Number(b.dataset.artist)));
          break;
        }
        case 'podcasts': {
          const podGen = navGen;
          if (state.placeHold) state.placeHold();
          main.innerHTML = pageHead('Podcasts', null) + '<div id="podpage"><div class="skeleton" style="height:140px"></div></div>';
          const host = $('#podpage', main);
          await mountPodcastsHub(host, {
            api,
            phone: phoneMode(),
            live: () => podGen === navGen && state.view === 'podcasts' && host.isConnected,
            onSubs: (subs) => {
              if (podGen !== navGen || state.view !== 'podcasts') return;
              const h2 = $('.page-head h2', main);
              if (h2) h2.innerHTML = `Podcasts${subs.length ? `<span class="count">${esc(fmtCount(subs.length))}</span>` : ''}`;
            },
          });
          break;
        }
        case 'podcast':
        case 'source-item': {
          const gen = navGen;
          loading();
          const isPod = v === 'podcast';
          const { id } = state.viewArg;
          const source = isPod ? 'podcasts' : state.viewArg.source;
          const sameShow = () => gen === navGen && state.view === v && state.viewArg && state.viewArg.id === id && (isPod || state.viewArg.source === source);
          const srcName = ((state.sources || []).find((x) => x.id === source) || { name: source === 'podcasts' ? 'Podcasts' : source }).name;
          const backTo = source === 'podcasts' ? ['podcasts', 'Podcasts'] : ['sources', srcName];
          const itemPath = source === 'podcasts'
            ? `/podcasts/shows/${encodeURIComponent(id)}`
            : `/sources/${encodeURIComponent(source)}/items/${encodeURIComponent(id)}`;
          let it;
          try { it = await api('GET', itemPath); }
          catch (e) {
            if (!sameShow()) return;
            // An item the service won't play (the archive restricts it): the plain reason, nothing to play
            main.innerHTML = backBtn(backTo[0], backTo[1]) + `<div class="page-head"><div><div class="eyebrow">${esc(source === 'podcasts' ? 'Podcast' : srcName)}</div><h1>${esc(id)}</h1></div></div><p class="notice warn" role="status">${esc(e.message)}</p>`;
            break;
          }
          if (!sameShow()) return;
          const isList = /^(playlist|mix|track|video):/.test(String(id)) || source === 'radio';
          // (an Audius item is one song, not an album: its title is no album's name, as in the node's queue_item.
          // A podcast and an audiobook have no album page to link to)
          const isAlbum = !isList && source !== 'audius';
          const listAlbumId = isAlbum && !['podcasts', 'audiobookshelf'].includes(source) && it.url ? idOf(it.url) : null;
          const canonTrackUri = (u) => { if (!u) return null; if (/^(https?:\/\/|pubky:\/\/)/.test(u)) return u; const p = npPageId(u); return (p && uriOf('song', p)) || null; };
          const qitems = it.tracks.map((t) => ({ uri: t.url, title: t.title, artist: t.artist || it.creator || '', album: t.album || (isAlbum ? it.title : ''), album_id: (t.album_url ? idOf(t.album_url) : null) || listAlbumId, duration_ms: t.duration_ms, image: t.image || it.image || null, ep_id: t.ep_id || null, resume_ms: t.played ? 0 : (t.position_ms || 0) }));
          // (a song the service gives no address for can't play: from a row, the songs from there that can;
          // that row itself has no ▶ or +, and a tap on it says why instead. Before, it went into the queue and
          // the player stayed on "Starting…")
          const playFrom = (i, replace = true) => playSourceItems(qitems.slice(i).filter((q) => q.uri), replace, 'end', replace ? { shuffle: false } : {}); // (Play: in order, shuffle off)
          const canHeart = !!(it.url && await (async () => { try { await api('GET', '/favourites?uri=' + encodeURIComponent(it.url)); return true; } catch { return false; } })());
          if (!sameShow()) return;
          // (a song the service gives no address for can't play: the album's own buttons leave it out;
          // Shuffle shows from two of those, as on a library album: one would play the same as Play; with
          // none, Play and the ⋯ (it holds only ways to play or keep these songs) are greyed out, as on an
          // empty Smart collection, instead of doing nothing)
          const playable = qitems.filter((q) => q.uri);
          const none = !playable.length;
          const songs = isList ? it.tracks.map((t) => {
            const pid = npPageId(t.url);
            const page = canonTrackUri(t.url);
            return {
              title: t.title,
              artist: t.artist || it.creator || '',
              album: t.album || '',
              album_id: t.album_url ? idOf(t.album_url) : null,
              duration_ms: t.duration_ms,
              image: t.image || it.image || null,
              uri: t.url || null,
              ...(page ? { page } : {}),
              ...(pid ? { id: pid } : {}),
              unavailable: t.url ? null : `Can’t play: ${srcName} gives no address for this song`,
            };
          }) : null;
          const subBtn = source === 'podcasts' ? `<span class="pod-sub-wrap"><button class="btn ${it.subscribed ? '' : 'primary'}" id="podsub" data-sub="${it.subscribed ? '1' : '0'}">${it.subscribed ? 'Subscribed' : 'Subscribe'}</button></span>` : '';
          if (source === 'podcasts') state.itemTitle = it.title || srcName;
          const unit = source === 'podcasts' ? 'episodes' : 'songs';
          const truncTotal = it.total_tracks && it.total_tracks > it.tracks.length ? it.total_tracks : null;
          const truncCount = it.truncated ? `${countOf(it.tracks.length, unit)}${truncTotal ? ` of ${truncTotal}` : ''}` : countOf(it.tracks.length, unit);
          const truncWarn = it.truncated
            ? `<p class="notice warn" id="srctruncwarn" role="status">Showing the first ${countOf(it.tracks.length, unit)}${truncTotal ? ` of ${truncTotal}: ${countOf(truncTotal - it.tracks.length, unit)} omitted` : ': some were omitted to keep this page fast'}.</p>`
            : '';
          main.innerHTML = backBtn(backTo[0], backTo[1]) + `<div class="artist-hero${source === 'podcasts' ? ' pod-hero' : ''}"><div class="portrait" style="border-radius:12px;background:hsl(${hue(it.title)} 35% 28%)"><span aria-hidden="true">${esc(initials(it.title))}</span>${it.image ? `<img src="${esc(imgSrc(it.image))}" alt="" data-err="remove">` : ''}${coverBadge(source)}</div><div class="grow"><div class="page-head"><div><div class="eyebrow">${esc(source === 'podcasts' ? 'Podcast' : srcName)}</div><h1>${esc(it.title)}</h1><div class="muted">${esc([it.creator, it.year, truncCount].filter(Boolean).join(' · '))}${webUrl(it.url) ? ` · <a href="${esc(webUrl(it.url))}" target="_blank" rel="noopener">open</a>` : ''}${it.licence ? (/^https?:/.test(it.licence) ? ` · <a href="${esc(webUrl(it.licence))}" target="_blank" rel="noopener">licence</a>` : ` · ${esc(it.licence)}`) : ''}${it.library_album_id ? ` · <button class="link" id="ainlib">in your library</button>` : ''}</div></div><div class="actions">${subBtn}<button class="btn ${source === 'podcasts' && !it.subscribed ? '' : 'primary'}" id="aplay"${none ? ' disabled' : ''}>${icon('play')} Play</button>${playable.length > 1 ? `<button class="btn" id="ashuffle">${icon('shuffle')} Shuffle</button>` : ''}${canHeart ? `<button class="btn icon-only ${state.favUris.has(it.url) ? 'on' : ''}" id="aheart" aria-pressed="${state.favUris.has(it.url)}" title="${state.favUris.has(it.url) ? 'Remove from Bookmarks' : 'Add to Bookmarks'}" aria-label="${esc(heartWords(state.favUris.has(it.url), it.title || (isList ? 'this list' : 'this album')))}">${icon(state.favUris.has(it.url) ? 'bookmark-fill' : 'bookmark')}</button>` : ''}<button aria-haspopup="menu" aria-expanded="false" class="btn ghost" id="amenu"${none ? ' disabled' : ''} title="More" aria-label="More">${icon('more')}</button></div></div>${it.description ? `<p class="bio">${esc(it.description.slice(0, 600))}${it.description.length > 600 ? '…' : ''}</p>` : ''}</div></div>`
            + truncWarn
            + (isList
              ? `<section class="section" id="srcsongs">${songRows(songs, { numbers: 'index', showAlbum: true, covers: true, rowClass: (t) => (t.unavailable ? 'noaddr unavail' : '') })}</section>`
              : `<div class="tracks src-tracks">${it.tracks.map((t, i) => { const on = !!t.url && t.url === npUri(); const pub = typeof t.published === 'number' ? new Date(t.published * 1000).toLocaleDateString() : t.published; const canResume = source === 'podcasts' && t.position_ms > 5000 && !t.played; const resumeText = canResume ? (t.duration_ms ? `${fmt(t.position_ms)} of ${fmt(t.duration_ms)}` : `at ${fmt(t.position_ms)}`) : ''; const epBadge = source === 'podcasts' && t.played ? ' <span class="pill ok">Played</span>' : ''; const titleHtml = source === 'podcasts' ? `<span class="pod-epname">${esc(t.title)}</span>${epBadge}` : `${esc(t.title)}${epBadge}`; const playTitle = canResume ? `Resume from ${fmt(t.position_ms)}` : 'Play from here'; const playLabel = canResume ? `Resume ${t.title} at ${fmt(t.position_ms)}` : rowWords.play(t.title); return `<div class="track compact${on ? ' cur' : ''}${t.url ? '' : ' noaddr'}"${t.url ? '' : ` title="${esc(`Can’t play: ${srcName} gives no address for this song`)}"`} data-i="${i}" data-np="${esc(t.url || '')}"${on ? ' aria-current="true"' : ''}><div class="no"><span class="num">${t.track_no ?? i + 1}</span>${t.url ? `<button class="rowplay" data-aplay="${i}" title="${esc(playTitle)}" aria-label="${esc(playLabel)}">${icon('play')}</button>` : ''}</div><div class="main-col"><div class="title${source === 'podcasts' ? ' pod-title' : ''}">${titleHtml}${t.url ? '' : '<span class="sr-only"> (can’t play)</span>'}</div><div class="by">${esc([t.artist || it.creator || '', pub, resumeText].filter(Boolean).join(' · '))}</div></div><div class="fmt-col"><span class="fmt">${esc(t.format)}</span></div><div class="dur">${t.duration_ms ? fmt(t.duration_ms) : ''}</div><div class="row-actions${t.url ? ' has-more' : ''}">${t.url ? `<button class="icon-btn" data-aadd1="${i}" title="Add to queue" aria-label="${esc(rowWords.add(t.title))}">${icon('plus')}</button><button aria-haspopup="menu" aria-expanded="false" class="icon-btn" data-act="more" data-amore1="${i}" title="More" aria-label="${esc(rowWords.more(t.title))}">${icon('more')}</button>` : ''}</div></div>`; }).join('')}</div>`);
          const podSubBtn = $('#podsub');
          if (podSubBtn) podSubBtn.onclick = async () => {
            podSubBtn.disabled = true;
            try {
              if (it.subscribed && it.feed_id) {
                await api('DELETE', `/podcasts/subscriptions/${encodeURIComponent(it.feed_id)}`);
                toast('Unsubscribed');
                homeCache.clear();
                if (!sameShow()) return;
                if (it.feed_url && source === 'podcasts') {
                  setView('podcast', { id: 'feed:' + b64u(it.feed_url) }, 'replace');
                  return;
                }
              } else {
                const feedUrl = it.feed_url || (id.startsWith('feed:') ? (() => { try { return unb64u(id.slice(5)); } catch { return ''; } })() : '') || it.url;
                await api('POST', '/podcasts/subscriptions', { feed: feedUrl });
                toast(`Subscribed to ${it.title}`);
                homeCache.clear();
                if (!sameShow()) return;
              }
              render();
            } catch (e) { toast(e.message, 'error'); if (podSubBtn.isConnected) podSubBtn.disabled = false; }
          };
          // The same buttons as a library album's: Play, Shuffle, the heart and ⋯ (Play next, Add to queue,
          // Add to collection…: the collection only where they are kept, not in phone mode). Before, Add to
          // queue and Collection were buttons of their own, and on a phone the four took two rows.
          const colUris = playable.map((q) => canonTrackUri(q.uri)).filter(Boolean);
          $('#aplay').onclick = () => playSourceItems(playable, true, 'end', { shuffle: false });
          const ash = $('#ashuffle'); if (ash) ash.onclick = () => playSourceItems(playable, true, 'end', { shuffle: true });
          $('#amenu').onclick = (e) => { e.stopPropagation(); const b = e.currentTarget; const dlId = source === 'podcasts' ? (it.feed_id || id) : id; showMenu(b, [{ title: it.title },
            { label: 'Play next', icon: 'playnext', run: () => playSourceItems(playable, false, 'next') },
            { label: 'Add to queue', icon: 'plus', run: () => playSourceItems(playable, false, 'end') },
            ...(offers('collections') && colUris.length ? [{ label: 'Add to collection…', icon: 'playlist', run: () => keepMenuRowFocus(b, {}, () => uriMenu(b, colUris, it.title)) }] : []),
            ...((source === 'tidal' || source === 'qobuz' || (['archive', 'podcasts', 'subsonic', 'jellyfin', 'plex'].includes(source) && phoneMode())) ? svcDlItems({ svc: source, id: dlId }, it.title) : [])]); };
          const sameTarget = () => state.view === v && state.viewArg && state.viewArg.id === id && (isPod || state.viewArg.source === source);
          const ah = $('#aheart');
          sourceHeartPaint = () => {
            const now = sameTarget() ? $('#aheart', main) : null;
            if (now) setHeart(now, state.favUris.has(it.url), it.title || (isList ? 'this list' : 'this album'));
          };
          if (ah) ah.onclick = async () => {
            const on = state.favUris.has(it.url);
            try {
              if (!await setFavourite({ uri: it.url }, !on, true, false, favMeta({ title: it.title, artist: it.creator, image: it.image, kind: isList ? 'playlist' : 'album', site: srcName || source }))) return;
              // (this page drawn again, or left and opened again, meanwhile: the heart on it now)
              sourceHeartPaint();
            } catch (er) { toast(er.message, 'error'); }
          };
          const ainlib = $('#ainlib'); if (ainlib) ainlib.onclick = () => setView('album', it.library_album_id);
          if (isList) {
            bindSongRows($('#srcsongs', main), songs, {
              play: (list, idx, how, _pf, anchorEl, _fb, opts) => {
                const s = list[idx];
                if (s && !s.uri) { toast(s.unavailable || `Can’t play: ${srcName} gives no address for this song`); return false; }
                return playSongs(list, idx, how, null, anchorEl, undefined, opts);
              },
            });
            break;
          }
          $$('[data-aplay]', main).forEach((b) => b.onclick = () => playFrom(Number(b.dataset.aplay), true));
          // A click on a song's row plays from there, as on a library album's or a playlist's rows (on a
          // touch screen the ▶ only shows on hover, so the row is the way to it). Its buttons keep their
          // own click; the second click of a double click, or a drag that selects its text, doesn't start it
          $$('.src-tracks > .track', main).forEach((r) => {
            r.onmousedown = (e) => { if (e.detail > 1 && !e.target.closest('a, button, input, select, textarea, label')) e.preventDefault(); };
            r.onclick = (e) => {
              if (e.target.closest('a, button')) return;
              if (r.classList.contains('noaddr')) { toast(r.title); return; } // (a phone shows no tooltip: say why)
              const s = getSelection(); if ((e.detail > 1 && clickWas === srcSpot(r)) || (String(s) !== '' && (r.contains(s.anchorNode) || r.contains(s.focusNode)))) return;
              state.startAnchor = null; // (a tap on the row, not a press of a Play: no spinner on one pressed before)
              playFrom(Number(r.dataset.i), true);
            };
          });
          // (the + and the ⋯'s Add to queue: one song to the end, the same way as Play next)
          const add1 = (i) => playSourceItems([qitems[i]], false, 'end');
          $$('[data-aadd1]', main).forEach((b) => b.onclick = () => add1(Number(b.dataset.aadd1)));
          // A song's ⋯, as on every other song row: Play next, Add to queue, Add to playlist… (one song
          // by its address). Phones and touch screens then show only the ⋯ (the + is in it), and a
          // swipe or a long press on the row works as on a library row. Before, the rows had only +, so
          // a phone could neither play one song next nor put one in a playlist from here.
          // Add to playlist… only where playlists can be kept, as in the shared song menus: the Android app
          // without a node has no 'collections' (its /playlists answers 503), so there a left swipe picks
          // nothing instead of ending in "This needs an Odeion node".
          $$('[data-amore1]', main).forEach((b) => b.onclick = (e) => { e.stopPropagation(); const i = Number(b.dataset.amore1); const t = it.tracks[i]; const dlRef = (['podcasts', 'subsonic', 'jellyfin', 'plex'].includes(source) && phoneMode()) ? svcRefOf(t.url) : null; const trackCol = canonTrackUri(t.url); showMenu(b, [{ title: t.title },
            ...(source === 'podcasts' && t.position_ms > 5000 && !t.played ? [{ label: 'Play from start', icon: 'play', run: () => playSourceItems([{ ...qitems[i], resume_ms: 0 }], true, 'end', { shuffle: false }) }] : []),
            { label: 'Play next', icon: 'playnext', run: () => playSourceItems([qitems[i]], false, 'next') },
            { label: 'Add to queue', icon: 'plus', run: () => add1(i) },
            ...(source === 'podcasts' && t.ep_id ? [{ label: t.played ? 'Mark unplayed' : 'Mark played', icon: 'check', run: async () => { try { await api('PUT', `/podcasts/progress/${encodeURIComponent(t.ep_id)}`, { position_ms: t.played ? 0 : (t.duration_ms || t.position_ms || 0), played: !t.played, ...nextPodMeta() }); homeCache.clear(); if (sameShow()) render(); } catch (er) { toast(er.message, 'error'); } } }] : []),
            ...(offers('collections') && trackCol ? [{ label: 'Add to collection…', icon: 'playlist', run: () => keepMenuRowFocus(b, {}, () => uriMenu(b, [trackCol], t.title)) }] : []),
            ...(dlRef ? svcDlItems(dlRef, t.title) : [])]); });
          break;
        }
        case 'radio': {
          const radioGen = navGen;
          const wantedR = state.viewArg && state.viewArg.q;
          if (wantedR) state.radioSearchNav = Math.max(state.radioSearchNav || 0, radioGen);
          if (wantedR && (!state.radioResults || state.radioResults.q !== wantedR)) {
            try {
              const r = await api('GET', '/radio/search?limit=40&q=' + encodeURIComponent(wantedR));
              if (radioGen !== navGen || state.view !== 'radio') return;
              state.radioResults = { q: wantedR, stations: r.stations, nav: radioGen };
            } catch (e) {
              if (radioGen !== navGen || state.view !== 'radio') return;
              toast(e.message, 'error');
              state.radioResults = { q: wantedR, stations: [], nav: radioGen };
            }
          }
          const [savedRes, curatedRes] = await Promise.all([
            api('GET', '/radio/stations'),
            api('GET', '/radio/curated').catch(() => ({ stations: [] })),
          ]);
          const saved = savedRes.stations || [];
          const curated = (curatedRes && curatedRes.stations) || [];
          if (radioGen !== navGen || state.view !== 'radio') return;
          // (read once its answers are in: where they scrolled or tabbed to meanwhile is kept)
          const again = redrawing('radio');
          const rf = again ? state.radioFocus : null; state.radioFocus = null;
          const place = again ? keepPlace() : null;
          const oldRq = again ? $('#rq', main) : null;
          const typedRq = oldRq ? { val: oldRq.value, focused: document.activeElement === oldRq, s: oldRq.selectionStart, e: oldRq.selectionEnd, dir: oldRq.selectionDirection } : null;
          const row = (st, isSaved, isCurated = false) => `<div class="list-row clickable" data-st-row="${esc(st.id)}"${isSaved ? ' data-st-saved' : isCurated ? ' data-st-curated' : ''}><button class="icon-btn" data-st-play="${esc(st.id)}" title="Play" aria-label="Play ${esc(st.name || 'this station')}">${icon('play')}</button><div class="avatar" style="background:hsl(${hue(st.name)} 35% 28%);overflow:hidden">${st.favicon ? `<img src="${esc(st.favicon)}" alt="" style="width:100%;height:100%;object-fit:cover" data-err="remove">` : esc(initials(st.name))}</div><div class="grow"><div class="name">${esc(st.name)}</div><div class="sub">${esc([st.country, st.codec ? st.codec + (st.bitrate ? ' ' + st.bitrate + ' kbps' : '') : '', (st.tags || []).slice(0, 4).join(', ')].filter(Boolean).join(' · '))}</div></div>${isSaved ? `<button class="btn sm ghost" data-st-del="${esc(st.id)}">Remove</button>` : saved.some((x) => x.url === st.url) ? '<span class="pill ok">saved</span>' : `<button class="btn sm" data-st-save="${esc(st.id)}">Save</button>`}${webUrl(st.homepage) ? `<a class="icon-btn" href="${esc(webUrl(st.homepage))}" target="_blank" rel="noopener" title="Homepage">${icon('external')}</a>` : ''}</div>`;
          const results = state.radioResults || { q: '', stations: [] };
          const savedSec = saved.length ? `<section class="section" id="rsaved"><div class="section-head"><h3>Saved stations</h3></div><div class="list">${saved.map((st) => row(st, true)).join('')}</div></section>` : '';
          const curatedSec = curated.length ? `<section class="section" id="rcurated"><div class="section-head"><h3>Featured channels</h3></div><div class="list">${curated.map((st) => row(st, false, true)).join('')}</div></section>` : '';
          const resultsSec = results.q ? `<section class="section" id="rresults"><div class="section-head"><h3>Results for “${esc(results.q)}”</h3></div>${results.stations.length ? `<div class="list">${results.stations.map((st) => row(st, false)).join('')}</div>` : '<p class="muted">No stations matched.</p>'}</section>` : '';
          const noStations = emptyState('radio', 'No stations yet', 'Search the directory above and save the ones you like.');
          main.innerHTML = pageHead('Radio', 'internet radio via radio-browser.info')
            + `<div class="toolbar"><input class="input" id="rq" type="search" aria-label="Station search" placeholder="Search stations by name (jazz, FIP, BBC 6…)" value="${esc(results.q)}"><button class="btn primary" id="rsearch">${icon('search')} Search</button><span class="muted small">Streams play cleanly; lossy codecs show as Lossy in the signal path.</span></div>`
            // (a search's results come first, so a phone shows them without scrolling past the saved stations;
            // on a later visit the saved ones are first again, with that search's results below)
            + (results.q ? (wantedR || results.nav === navGen ? resultsSec + savedSec + curatedSec : savedSec + curatedSec + resultsSec) : (savedSec + curatedSec || noStations));
          // (each row's own station: a saved one the directory now lists with a new address is in both lists)
          const stationOf = (el) => { const r = el.closest('[data-st-row]'); return (r.hasAttribute('data-st-saved') ? saved : r.hasAttribute('data-st-curated') ? curated : results.stations).find((x) => x.id === r.dataset.stRow); };
          // (one search at a time: a newer one, or the box emptied, ends the one still running, so its
          // answer stays away and Search can be pressed again. The results go from the page as it
          // stands: the box being typed in stays the same one)
          const clearResults = () => {
            if (state.radioAsk) state.radioAsk.abort();
            state.radioSearchNav = Math.max(state.radioSearchNav || 0, radioGen);
            if (!state.radioResults) return;
            state.radioResults = null;
            if (state.viewArg && state.viewArg.q) { state.viewArg = undefined; try { history.replaceState({ ...(history.state || {}), arg: null }, '', '/radio'); } catch { /* sandboxed */ } }
            const r = $('#rresults', main); if (!r) return;
            if (saved.length) r.remove(); else r.outerHTML = noStations;
          };
          const doSearch = async () => {
            const q = $('#rq').value.trim();
            if (!q) { clearResults(); return; }
            if (state.radioAsk) state.radioAsk.abort();
            const ask = state.radioAsk = new AbortController(); ask.q = q;
            state.radioSearchNav = Math.max(state.radioSearchNav || 0, radioGen);
            const staleRadio = () => (state.radioResults && (state.radioResults.nav || 0) > radioGen) || (state.radioSearchNav || 0) > radioGen || (radioGen !== navGen && state.view === 'radio' && state.viewArg && state.viewArg.q);
            try {
              const r = await api('GET', '/radio/search?limit=40&q=' + encodeURIComponent(q), undefined, { signal: ask.signal });
              if (ask.signal.aborted) return;
              // (Radio left meanwhile: its results wait there for a later visit, and no other page's address changes;
              // opened again since with a search of its own, a link's, or cleared: that newer visit stands)
              if (staleRadio()) return;
              state.radioResults = { q, stations: r.stations, nav: radioGen };
              if (state.view !== 'radio') return;
              if (radioGen === navGen && state.viewArg && state.viewArg.q && state.viewArg.q !== q) { state.viewArg = { q }; try { history.replaceState({ ...(history.state || {}), arg: { q } }, '', `/radio?q=${encodeURIComponent(q)}`); } catch { /* sandboxed */ } }
              render();
            } catch (e) {
              // (a /radio?q=… link opened after leaving leaves an earlier search running without aborting it)
              if (!ask.signal.aborted && state.view === 'radio' && !staleRadio()) toast(e.message, 'error');
            }
          };
          const rqEl = $('#rq');
          if (typedRq && typedRq.val !== results.q) rqEl.value = typedRq.val;
          $('#rsearch').onclick = doSearch;
          rqEl.onkeydown = (e) => {
            if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && !e.repeat) {
              // (other words than the search still running: that one ends, which frees the button a moment later)
              if (state.radioAsk && state.radioAsk.q !== rqEl.value.trim()) state.radioAsk.abort();
              setTimeout(() => { const b = $('#rsearch'); if (b) b.click(); });
            }
            else if (escKey(e) && rqEl.value) { e.preventDefault(); rqEl.value = ''; rqEl.dispatchEvent(new Event('input', { bubbles: true })); }
          };
          needsText(rqEl, $('#rsearch'));
          rqEl.addEventListener('input', () => { if (!rqEl.value.trim()) clearResults(); });
          $$('[data-st-play]', main).forEach((b) => b.onclick = () => playStation(stationOf(b)));
          // The whole row plays the station, not only the small play button (fresh-eyes review)
          $$('[data-st-row]', main).forEach((r) => r.onclick = (e) => { if (e.target.closest('button, a, input')) return; state.startAnchor = null; playStation(stationOf(r)); });
          // A held Enter or Space acts once: the focus handed on to the next station's Remove, or to the
          // saved one's Play, doesn't go on removing stations or start one (as a collection's rows)
          $$('#rsaved, #rcurated, #rresults', main).forEach((box) => box.onkeydown = (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target.closest('[data-st-del], [data-st-save], [data-st-play]')) e.preventDefault(); });
          $$('[data-st-save]', main).forEach((b) => b.onclick = async () => {
            const had = document.activeElement === b; const id = b.dataset.stSave;
            try {
              await api('PUT', '/radio/stations', stationOf(b));
              toast('Station saved');
              // (left meanwhile: no other page is drawn again; left and opened again: Radio is, its list may be older)
              if (state.view !== 'radio') return;
              if (radioGen === navGen && had && (document.activeElement === b || lostFocus())) state.radioFocus = { save: id };
              render();
            } catch (e) { toast(e.message, 'error'); }
          });
          $$('[data-st-del]', main).forEach((b) => b.onclick = async () => {
            const had = document.activeElement === b;
            const idx = $$('#rsaved [data-st-row]', main).indexOf(b.closest('[data-st-row]'));
            try {
              await api('DELETE', `/radio/stations/${encodeURIComponent(b.dataset.stDel)}`);
              if (state.view !== 'radio') return;
              if (radioGen === navGen && had && (document.activeElement === b || lostFocus())) state.radioFocus = { delIdx: idx };
              render();
            } catch (e) { toast(e.message, 'error'); }
          });
          state.drawnPage = 'radio';
          if (place) place();
          if (rf && lostFocus()) {
            let to = null;
            if (rf.save) to = $(`#rresults [data-st-row="${CSS.escape(rf.save)}"] [data-st-play], #rcurated [data-st-row="${CSS.escape(rf.save)}"] [data-st-play]`, main);
            else if (rf.delIdx != null) {
              const dels = $$('#rsaved [data-st-del]', main);
              to = dels[Math.min(rf.delIdx, dels.length - 1)] || $('#rresults [data-st-play]', main) || rqEl;
            }
            if (to) to.focus({ preventScroll: true });
          }
          if (typedRq && typedRq.focused && document.activeElement === rqEl) {
            try { rqEl.setSelectionRange(typedRq.s, typedRq.e, typedRq.dir || 'none'); } catch { /* no caret */ }
          }
          break;
        }
        case 'releases': {
          // View all of one release section: 48 a page, newest first; paging replaces the history
          // entry, so Back goes straight to the artist (one press, whatever page)
          const gen = state.pageGen = (state.pageGen || 0) + 1;
          const { id, section } = state.viewArg;
          const live = () => gen === state.pageGen && state.view === 'releases' && state.viewArg.id === id && state.viewArg.section === section;
          const key = (REL_SECTIONS.find(([, , slug]) => slug === section) || [])[0] || 'other';
          const refresh = state.viewArg.refresh ? '?refresh=1' : ''; delete state.viewArg.refresh;
          // The next page's Back label, even when this one fails to load (drawn again in place, it
          // keeps the artist's name its last draw gave it while the new answer comes)
          state.relTitle = state.relTitle || (REL_SECTIONS.find(([k]) => k === key) || [, 'Releases'])[1];
          const pageKey = `releases:${id}:${section}`; const again = !refresh && redrawing(pageKey);
          if (!again) loading();
          let pg;
          try { pg = await api('GET', `/item/artist/${encodeURIComponent(id)}${refresh}`); }
          catch (e) {
            if (!live()) return; state.drawnPage = null; if (state.placeHold) state.placeHold();
            const gone = e && e.status === 404 && /^lib-\d+$/.test(String(id));
            const backTarget = gone ? 'artists' : `item:artist:${id}`;
            main.innerHTML = `<div class="pagebar">${backBtn(backTarget, gone ? 'Artists' : 'Artist')}</div>` + (gone ? '<div class="notice" role="status" data-gone>This artist isn’t in the library any more.</div>' : `<div class="notice retry">${esc(e.message)} <button class="btn sm" id="irelretry">Try again</button></div>`);
            $('[data-back]', main).onclick = () => goBack(backTarget);
            if (!gone) bindRelRetry();
            break;
          }
          if (!live()) return;
          pg.albums = pg.albums || [];
          const g = relGroups(pg.albums); const list = g[key];
          const name = pg.title || 'Artist'; const title = relTitle(key, g);
          // (the tab and the next page's Back say whose: "Albums by Sefa", not the library's Albums)
          state.relTitle = pg.title ? (key === 'mine' ? `${pg.title} in your library` : `${title} by ${pg.title}`) : title; state.itemSection = 'artists';
          const pages = Math.max(1, Math.ceil(list.length / REL_PAGE));
          const page = Math.min(Math.max(1, Math.floor(Number(state.viewArg.page) || 1)), pages);
          const shown = list.slice((page - 1) * REL_PAGE, page * REL_PAGE);
          const stuck = (state.viewArg.tries || 0) >= 12;
          const place = again ? keepPlace() : null;
          main.innerHTML = `<div class="pagebar">${backBtn(`item:artist:${id}`, name)}</div>`
            + `<div class="page-head"><div><div class="eyebrow">${esc(name)}</div><h1>${esc(title)}</h1></div></div>`
            + `<div id="ialbums" class="relsecs">${relStatus(pg, stuck)}`
            + (shown.length ? itemTileGrid(shown.map((a) => relTile(a, key)), 'album') : pg.pending ? relSkeleton() : pg.catalogue && pg.catalogue.error ? '' : '<p class="muted small relempty">No releases here.</p>')
            + `</div>${list.length ? `<nav class="pager" aria-label="Pages of ${esc(title)}"><button class="btn sm" data-relpage="prev" ${page <= 1 ? 'disabled' : ''}>${icon('back')} Previous</button><span class="pageinfo muted small" aria-live="polite">Page ${page} of ${pages} · ${relCount(list.length, pg.catalogue)} releases</span><button class="btn sm" data-relpage="next" ${page >= pages ? 'disabled' : ''}>Next</button></nav>` : ''}`;
          $('[data-back]', main).onclick = () => goBack(`item:artist:${id}`);
          bindItemTiles($('#ialbums', main), shown, 'album');
          $$('[data-relpage]', main).forEach((b) => b.onclick = () => {
            const had = main.contains(document.activeElement);
            const p = setView('releases', { id, section, page: page + (b.dataset.relpage === 'next' ? 1 : -1) }, 'replace');
            const gen = navGen; const act = watchAct(had);
            const placeFocus = () => {
              act.stop();
              if (!had || act.acted() || gen !== navGen || !lostFocus()) return;
              const to = $('#irelretry', main) || ($('[data-gone]', main) && $('[data-back]', main));
              if (to) to.focus({ preventScroll: true }); else focusPage();
            };
            Promise.resolve(p).then(placeFocus, placeFocus);
          });
          bindRelRetry();
          state.drawnPage = pageKey; if (place) place();
          if ((pg.pending || pg.about_pending) && !stuck) { const tries = (state.viewArg.tries || 0) + 1; setTimeout(() => { if (!live()) return; state.viewArg.tries = tries; render(); }, 3000); }
          break;
        }
