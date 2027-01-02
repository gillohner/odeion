  // Smart collections: tag-first editor, unified songs across sources, personal play order (ADR 0015).
  let deletedSmartPop = null;
  const leaveDeletedSmart = () => {
    if (navDepth > 0 && (history.state?.fromPath === '/playlists' || history.state?.fromPath === '/collections')) {
      goBack('playlists');
      return;
    }
    setView('playlists', undefined, 'replace');
  };
  const SMART_REACHES = [
    ['me', 'me', 'Your own tags, library, bookmarks, and TIDAL and Qobuz favourites'],
    ['following', 'people I follow', 'Songs they tagged on Pubky'],
    ['friends', 'friends', 'Mutual follows on Pubky'],
    ['wot', 'My network', 'People your follows follow on Pubky'],
    ['all', 'everyone', 'Public tags across Pubky'],
    ['suggested', 'Suggested', ''],
  ];

  const safeImg = (u) => (u && (u.startsWith('/v1/') || webUrl(u)) ? imgSrc(u) : null);

  const smartSongsOf = (d, libGen) => {
    if (Array.isArray(d.items) && d.items.length) {
      rememberTracks(d.items.map((r) => r.track).filter((t) => t && t.id != null), libGen);
      return d.items.map((r, k) => {
        const t = r.track;
        const lib = !r.plays_from
          || r.plays_from.service === 'library'
          || (!!t && !r.stream_uri && r.plays_from.mode === 'connect');
        const base = {
          plays: r.plays_from || null,
          unavailable: r.plays_from ? null : (r.reason || (t ? null : 'Not on your connected services')),
          sources: r.sources || [],
          entry_uris: Array.isArray(r.entry_uris) ? r.entry_uris : [],
          connect: r.connect || [],
          sites: r.sites || [],
          tags: r.tags || [],
          suggested: r.suggested || [],
          tagged_by: r.tagged_by || [],
          why: r.why || null,
        };
        if (t && lib) {
          return {
            ...base,
            no: k + 1,
            title: t.title,
            artist: artists(t),
            artists: t.artists,
            artist_id: t.artists && t.artists[0] && t.artists[0].id != null ? 'lib-' + t.artists[0].id : null,
            album: t.album && t.album.title,
            album_id: t.album && t.album.id != null ? 'lib-' + t.album.id : null,
            image: safeImg(r.image) || (t.album && t.album.id != null ? `/v1/library/albums/${t.album.id}/cover` : null),
            duration_ms: t.duration_ms,
            track_id: t.id,
            id: trackPageId(t),
            page: r.page || r.uri,
          };
        }
        return {
          ...base,
          no: k + 1,
          title: itemName({ title: r.title, site: r.site, uri: r.uri, plays: r.plays_from }),
          artist: r.artist,
          album: r.album || '',
          album_id: r.album_id || null,
          image: safeImg(r.image),
          duration_ms: r.duration_ms,
          track_id: r.plays_from && r.plays_from.service === 'library' ? r.track_id : null,
          uri: r.stream_uri || null,
          page: r.page || r.uri,
          id: idOf(r.uri),
        };
      });
    }
    rememberTracks((d.tracks || []).filter((t) => t && t.id != null), libGen);
    return (d.tracks || []).map((t, k) => ({
      no: k + 1,
      title: t.title,
      artist: artists(t),
      artists: t.artists,
      artist_id: t.artists && t.artists[0] && t.artists[0].id != null ? 'lib-' + t.artists[0].id : null,
      album: t.album && t.album.title,
      album_id: t.album && t.album.id != null ? 'lib-' + t.album.id : null,
      duration_ms: t.duration_ms,
      track_id: t.id,
      id: trackPageId(t),
    }));
  };

  // (where a song plays from is the badge on its cover; in words only in a list without covers)
  const smartRowUnder = (songs) => (t) => {
    const bits = [];
    if (!songs.some((x) => x.image) && t.plays && t.plays.service && t.plays.service !== 'library') bits.push(`<span class="muted small">${esc(srcName(t.plays.service))}</span>`);
    if (t.unavailable) bits.push(`<span class="muted small">${esc(t.unavailable)}</span>`);
    if (t.why) {
      bits.push(`<span class="muted small">${esc(t.why)}</span>`);
    } else if (t.tagged_by && t.tagged_by.length) {
      const who = t.tagged_by.slice(0, 3).map((x) => x.name || shortKey(x.key)).join(', ');
      bits.push(`<span class="muted small">tagged by ${esc(who)}</span>`);
    }
    return bits.length ? `<div class="sub">${bits.join(' · ')}</div>` : '';
  };

  const smartMetaLine = (p, d) => {
    const bits = [];
    const tags = (p.tags || []).filter(Boolean);
    if (tags.length) {
      const knownReach = SMART_REACHES.find(([k]) => k === (p.reach || 'me'));
      const rLabel = knownReach ? knownReach[1] : p.reach;
      const scopeBits = p.reach === 'suggested' ? [] : [...(p.tag_albums ? ['albums'] : []), ...(p.tag_artists ? ['artists'] : [])];
      const scopeText = scopeBits.length ? ` · including ${scopeBits.join(' and ')}` : '';
      bits.push(`<div class="chips smmeta-tags">${tags.map((l) => tagChip(l, { attrs: `data-smtaggo="${esc(l)}"`, title: `Open #${l}` })).join('')}<span class="muted small">${tags.length > 1 && p.match === 'all' ? 'all tags · ' : ''}${p.reach === 'suggested' ? 'Suggested' : `tagged by ${esc(rLabel)}`}${scopeText}</span></div>`);
    }
    const unavail = smartUnusableNote(p);
    if (unavail) bits.push(`<p class="muted small smunavail-note" id="smunusable">${esc(unavail)}</p>`);
    if (d.unchecked) bits.push(`<p class="muted small" id="smunchecked">${countOf(d.unchecked, 'songs')} left out because a rule cannot be checked on them.</p>`);
    if (d.network_note) bits.push(`<p class="muted small">${esc(d.network_note)}</p>`);
    return bits.join('');
  };

  const renderSuggestedSongs = ({ box, kind, id, again = false, onAdded, isCurrent }) => {
    if (!box) return;
    state.colSugg = state.colSugg || {};
    const key = `${kind}:${id}`;
    const entry = state.colSugg[key] || (state.colSugg[key] = { offset: 0, want: null, page: null, err: null, reqSeq: 0 });
    if (!again) {
      entry.err = null;
      entry.pendingFocus = null;
      // (opened again after Show others reached an empty end: from the first page, not that end again)
      if (entry.offset > 0 && entry.page && !(entry.page.items || []).length && !entry.page.has_more) { entry.offset = 0; entry.want = null; entry.page = null; }
    }
    // (usedNav: the page visit in which a song was added or dismissed here, or Try again / Show others
    // pressed; drawn again in that visit, after a pin or a library change, it still counts)
    const used = () => entry.usedNav === navGen;
    const toRow = (s, k) => ({
      no: k + 1,
      title: s.title || 'Unknown track',
      artist: s.artist || '',
      album: s.album || null,
      image: safeImg(s.image),
      duration_ms: s.duration_ms || null,
      track_id: s.track_id != null ? s.track_id : null,
      id: s.track_id != null ? 'lib-' + s.track_id : idOf(s.uri),
      uri: s.stream_uri || (s.track_id == null ? s.uri : null),
      page: s.uri || null,
      rawUri: s.uri,
      plays: s.plays_from ? { service: s.plays_from } : null,
      reason: s.reason || '',
    });

    const clearPendingFocus = () => {
      if (entry.pendingFocus && entry.pendingFocus.act) entry.pendingFocus.act.stop();
      entry.pendingFocus = null;
    };
    const takePendingFocus = () => {
      const pf = entry.pendingFocus;
      entry.pendingFocus = null;
      if (!pf) return null;
      const acted = !!(pf.act && pf.act.acted());
      if (pf.act) pf.act.stop();
      return !acted && pf.nav === navGen ? pf : null;
    };
    if (!again && entry.pendingFocus && entry.pendingFocus.nav !== navGen) clearPendingFocus();

    const captureFocus = () => {
      const a = document.activeElement;
      if (!a || !box.contains(a)) return null;
      if (a === $('h3', box)) return a.dataset.sgWait != null ? { kind: 'head' } : { kind: 'heading' };
      if (a.id === 'sgsretry') return { kind: 'retry' };
      if (a.id === 'sgsothers') return { kind: 'others' };
      const row = a.closest('[data-srow]');
      const idx = row ? Number(row.dataset.srow) : -1;
      const uri = row && entry.page && entry.page.items && entry.page.items[idx] ? entry.page.items[idx].uri : null;
      if (a.matches('[data-sgadd]')) return { kind: 'add', uri, idx };
      if (a.matches('[data-sgno]')) return { kind: 'no', uri, idx };
      return null;
    };

    const restoreFocus = (had, rows, act = null) => {
      if (!had || (act && act.acted()) || (had.act && had.act.acted()) || !lostFocus()) return;
      if (had.kind === 'heading') {
        const h = $('h3', box);
        if (h) focusPage(h);
        return;
      }
      const vis = (x) => (x && !x.hidden && x.getClientRects().length ? x : null);
      const othersBtn = vis($('#sgsothers', box));
      let el = null;
      if (had.kind === 'retry') {
        el = othersBtn || $('[data-sgadd="0"]', box);
      } else if (had.kind === 'head') {
        el = vis($('[data-sgadd="0"]', box)) || othersBtn;
      } else if (had.kind === 'others') {
        el = othersBtn;
      } else if (rows.length) {
        const matchIdx = had.uri ? rows.findIndex((r) => r.rawUri === had.uri) : -1;
        const idx = matchIdx >= 0 ? matchIdx : Math.min(Math.max(0, had.idx), rows.length - 1);
        el = vis($(`[data-${had.kind === 'add' ? 'sgadd' : 'sgno'}="${idx}"]`, box));
      }
      if (!el) el = othersBtn || $('[data-sgadd="0"]', box);
      if (!el) {
        const h = $('h3', box);
        if (h) { focusPage(h); return; }
      }
      if (el) el.focus({ preventScroll: true });
    };

    const removeSuggestion = (uri) => {
      if (!entry.page || !Array.isArray(entry.page.items)) return;
      const hadMore = !!entry.page.has_more;
      entry.page.items = entry.page.items.filter((x) => x.uri !== uri);
      if (!entry.page.items.length) {
        const atStart = entry.offset === 0;
        entry.err = null;
        if (!hadMore && !atStart) { entry.offset = 0; entry.want = 0; }
        entry.page = !hadMore && atStart
          ? { items: [], has_more: false, next_offset: null }
          : null;
      }
    };

    const paint = (act = null) => {
      if (!box.isConnected || !isCurrent()) return;
      const curHad = captureFocus();
      const items = (entry.page && entry.page.items) || [];
      const more = !!(entry.page && entry.page.has_more);
      box.hidden = false;
      const head = `<div class="section-head"><h3>Suggested songs</h3><button type="button" class="btn sm" id="sgsothers"${more ? '' : ' hidden'}>Show others</button></div>`;
      if (!items.length && entry.err) {
        if (curHad && curHad.kind !== 'head') clearPendingFocus();
        if ($('.sg-note', box)) return;
        const pending = curHad && curHad.kind !== 'head' ? null : takePendingFocus();
        box.innerHTML = head + '<p class="muted small sg-note" role="status">Couldn’t find songs for this collection. <button type="button" class="link" id="sgsretry">Try again</button></p>';
        const ob = $('#sgsothers', box);
        if (ob) ob.onclick = () => fetchPage(0, ob);
        const rt = $('#sgsretry', box);
        if (rt) rt.onclick = () => fetchPage(entry.offset, rt);
        if (((curHad && (curHad.kind === 'others' || curHad.kind === 'heading' || curHad.kind === 'head')) || pending) && !(act && act.acted()) && lostFocus() && rt) rt.focus({ preventScroll: true });
        return;
      }
      if (!entry.page) {
        const pf = entry.pendingFocus && !(entry.pendingFocus.act && entry.pendingFocus.act.acted()) && entry.pendingFocus.nav === navGen ? entry.pendingFocus : null;
        const wantHead = curHad || (pf && lostFocus() ? pf : null);
        box.innerHTML = head + '<p class="muted small">Finding songs for this collection…</p>';
        if (wantHead && !(act && act.acted()) && lostFocus()) {
          const h = $('h3', box);
          if (h) { h.dataset.sgWait = ''; focusPage(h); }
        }
        return;
      }
      if (curHad) clearPendingFocus();
      const had = curHad || takePendingFocus();
      if (!items.length) {
        // Nothing to suggest, and nothing asked here: no heading over a "none" line at the end of
        // every such collection (a person's empty sections are hidden alike). After an add, a Not
        // this, Try again or Show others in this visit the line stays: it answers that press, and
        // the keyboard, when it is in the section, keeps it.
        if (!more && !had && !used()) { box.hidden = true; box.textContent = ''; return; }
        box.innerHTML = head + '<p class="muted small">No suggested songs right now.</p>';
        const ob = $('#sgsothers', box);
        if (ob) ob.onclick = () => fetchPage(0, ob);
        restoreFocus(had, [], act);
        return;
      }
      const rows = items.map(toRow);
      box.innerHTML = head + songRows(rows, {
        // a monogram where a suggestion has no picture; app.css shows the column only when the songs
        // above have covers, so the titles line up
        covers: 'always',
        numbers: 'index',
        listClass: 'suggest-list',
        under: (t) => (t.reason ? `<div class="sub">${esc(t.reason)}</div>` : ''),
        extra: (t, k) => `<span class="sg-actions"><button type="button" class="icon-btn sg-add" data-sgadd="${k}" title="${kind === 'smart' ? 'Pin to collection' : 'Add to collection'}" aria-label="${esc((kind === 'smart' ? 'Pin ' : 'Add ') + t.title)}">${icon('plus')}</button><button type="button" class="btn sm ghost sg-no" data-sgno="${k}" aria-label="Not this: ${esc(t.title)}">Not this</button></span>`,
      });
      bindSongRows(box, rows, {});
      const writing = entry.writing || (entry.writing = new Set());
      const writeSuggestion = (e, r, fn, after) => {
        e.stopPropagation();
        if (!r || !r.rawUri || writing.has(r.rawUri)) return;
        writing.add(r.rawUri);
        return (async () => {
          entry.reqSeq++;
          const had = captureFocus();
          const act = had ? watchAct(true) : null;
          try {
            await fn(r);
            entry.usedNav = navGen;
          } catch (er) {
            if (entry.want !== entry.offset) entry.want = null;
            throw er;
          } finally {
            writing.delete(r.rawUri);
            if (act) act.stop();
          }
          if (!isCurrent()) return;
          const hadOnWrite = captureFocus();
          clearPendingFocus();
          removeSuggestion(r.rawUri);
          if (hadOnWrite) entry.pendingFocus = { ...hadOnWrite, nav: navGen, act: watchAct(true) };
          after(r);
        })();
      };
      $$('[data-sgadd]', box).forEach((btn) => {
        btn.onclick = (e) => writeSuggestion(e, rows[Number(btn.dataset.sgadd)], async (r) => {
          if (kind === 'smart') {
            await api('POST', `/smart/${encodeURIComponent(id)}/pin`, { uri: r.rawUri });
          } else {
            const payload = r.track_id != null && (r.rawUri.startsWith('track:') || r.rawUri.startsWith('library:'))
              ? { track_ids: [r.track_id] }
              : { uris: [r.rawUri] };
            await postPlaylistItems(id, payload);
          }
        }, (r) => {
          toast(kind === 'smart' ? `Pinned “${r.title}”` : `Added “${r.title}”`);
          paint();
          if (onAdded) onAdded(r);
          else fetchPage(entry.want != null ? entry.want : entry.offset);
        });
      });
      $$('[data-sgno]', box).forEach((btn) => {
        btn.onclick = (e) => writeSuggestion(e, rows[Number(btn.dataset.sgno)], (r) => api('POST', `/${kind}/${encodeURIComponent(id)}/suggestions/dismiss`, { uri: r.rawUri }), () => {
          paint();
          fetchPage(entry.want != null ? entry.want : entry.offset);
        });
      });
      const ob = $('#sgsothers', box);
      if (ob) {
        ob.onclick = () => {
          const next = entry.page && entry.page.next_offset != null ? entry.page.next_offset : 0;
          fetchPage(next, ob);
        };
      }
      restoreFocus(had, rows, act);
    };

    const fetchPage = async (offset, anchorBtn = null) => {
      const seq = ++entry.reqSeq;
      entry.want = offset;
      if (anchorBtn) entry.usedNav = navGen;
      const load = () => api('GET', `/${kind}/${encodeURIComponent(id)}/suggestions?offset=${offset}`);
      const act = anchorBtn && document.activeElement === anchorBtn ? watchAct(true, anchorBtn) : null;
      try {
        const res = anchorBtn ? await busy(anchorBtn, load) : await load();
        if (seq !== entry.reqSeq || !isCurrent()) return;
        entry.offset = offset;
        entry.page = res;
        entry.err = null;
        entry.want = null;
        paint(act);
      } catch (er) {
        if (seq === entry.reqSeq) entry.want = null;
        if (seq !== entry.reqSeq || !isCurrent()) return;
        const hadItems = !!(entry.page && Array.isArray(entry.page.items) && entry.page.items.length);
        if (hadItems) {
          entry.err = null;
          return;
        }
        entry.err = er;
        if (!$('.sg-note', box)) paint(act);
      } finally {
        if (act) act.stop();
      }
    };

    paint();
    fetchPage(entry.want != null ? entry.want : entry.offset);
  };

  const smartGoneOrFailed = (e) => (e && e.status === 404 ? '<div class="notice" role="status" data-gone>This smart collection isn’t here any more.</div>' : failedHtml(e));
  const smartInPage = () => main.contains(document.activeElement) && document.activeElement !== main;
  const showSmartLoadError = (e, had, act, still, focusRetry = false) => {
    state.drawnPage = null;
    if (state.placeHold) state.placeHold();
    main.innerHTML = backBtn('playlists', 'Collections') + smartGoneOrFailed(e);
    if ((still || (had && !act.acted())) && (lostFocus() || (focusRetry && !smartInPage()))) {
      const to = $('[data-failed] [data-retry]', main) || $('[data-back]', main);
      if (to) to.focus({ preventScroll: true });
    }
  };

  const renderSmartPage = async (api) => {
    const sid = state.viewArg;
    if (deletedSmartPop && deletedSmartPop.id === String(sid) && Date.now() - deletedSmartPop.at < 5000) {
      deletedSmartPop = null;
      leaveDeletedSmart();
      return;
    }
    deletedSmartPop = null;
    const pageKey = `smart:${sid}`;
    const again = redrawing(pageKey);
    const navAt = navGen;
    const smartDraw = state.smartDraw = (state.smartDraw || 0) + 1;
    const isAlive = () => state.view === 'smart' && state.viewArg === sid && navGen === navAt && state.smartDraw === smartDraw;
    const libGen = state.libGen || 0;
    const focusRetry = state.undoFocusRetry === navAt;
    if (focusRetry) state.undoFocusRetry = null;
    const had = smartInPage() || focusRetry;
    const act = watchAct(had);
    if (!again) loading();
    let d;
    try { d = await api('GET', `/smart/${encodeURIComponent(sid)}/tracks`); }
    catch (e) {
      act.stop();
      if (!isAlive()) return;
      showSmartLoadError(e, had, act, smartInPage(), focusRetry);
      return;
    }
    act.stop();
    if (!isAlive()) return;
    state.itemTitle = d.playlist.name;
    // (already here in full: Play must not read them one by one again)
    const drawSmart = (res) => {
      rememberTracks(res.tracks, libGen); rememberTracks((res.items || []).map((r) => r.track), libGen);
      const songs = smartSongsOf(res, libGen);
      const playable = songs.filter((t) => !t.unavailable && (t.track_id != null || t.uri));
      const covers = (Array.isArray(res.items) && res.items.length
        ? res.items.map((it) => (it.track && it.track.album && it.track.album.id != null ? `/v1/library/albums/${it.track.album.id}/cover` : safeImg(it.image)))
        : (res.tracks || []).map((t) => (t.album && t.album.id != null ? `/v1/library/albums/${t.album.id}/cover` : null)));
      return { songs, playable, covers };
    };
    let { songs, playable, covers } = drawSmart(d);
    const smartWhat = smartSummary(d.playlist);
    const place = again ? keepPlace() : null;
    main.innerHTML = backBtn('playlists', 'Collections') + `<div class="hero">${mosaic(covers, d.playlist.name)}<div><div class="eyebrow">Smart collection · updates automatically</div><h1>${esc(d.playlist.name)}</h1><p class="sub" id="smcounts">${countOf(songs.length, 'songs')}${d.matched > songs.length ? ` of ${d.matched} that match` : ''}${songs.length && playable.length < songs.length ? ` · ${playable.length ? `${playable.length} play here` : 'none can play here right now'}` : ''}${smartWhat ? ` · ${esc(smartWhat)}` : ''}</p>${smartMetaLine(d.playlist, d)}
        <div class="actions" style="margin-top:12px"><button class="btn primary" id="smplay" ${playable.length ? '' : `disabled title="${esc(songs.length ? 'None of these songs is on your services' : 'Nothing to play yet')}"`}>${icon('play')} Play</button>${playable.length > 1 ? `<button class="btn" id="smshuffle">${icon('shuffle')} Shuffle</button>` : ''}<button class="btn sm" id="smtagai" data-empty="${songs.length ? '0' : '1'}"${aiReady() && songs.length && canTag() ? '' : ' hidden'}>${icon('tag')} Tag these</button><button class="btn ghost" id="smedit">${icon('settings')} Edit</button></div></div></div>`
      + `<section class="section" id="smsongs"><div class="section-head"><h3>Songs</h3></div>${songs.length ? songRows(songs, { numbers: 'index', badge: true, under: smartRowUnder(songs) }) : '<p class="muted small">No song matches these rules right now.</p>'}</section>`
      + '<section class="section" id="smsuggest"></section>';
    $('[data-back]', main).onclick = () => goBack('playlists');
    $$('[data-smtaggo]', main).forEach((b) => b.onclick = () => setView('tag', b.dataset.smtaggo));
    if (songs.length) { bindSongRows($('#smsongs'), songs, {}); enableSelect($('#smsongs'), songs); }
    const wirePlay = () => {
      const pb = $('#smplay', main);
      if (pb) {
        pb.disabled = !playable.length;
        pb.title = playable.length ? '' : (songs.length ? 'None of these songs is on your services' : 'Nothing to play yet');
        pb.onclick = (e) => playSongs(playable, 0, 'replace', null, e.currentTarget, undefined, { shuffle: false });
      }
      let shBtn = $('#smshuffle', main);
      if (playable.length > 1) {
        if (!shBtn) {
          const acts = $('.hero .actions', main);
          const ref = $('#smtagai', acts) || $('#smedit', acts);
          if (acts) {
            shBtn = document.createElement('button');
            shBtn.className = 'btn'; shBtn.id = 'smshuffle';
            shBtn.innerHTML = `${icon('shuffle')} Shuffle`;
            acts.insertBefore(shBtn, ref);
          }
        }
        if (shBtn) shBtn.onclick = (e) => playSongs(playable, 0, 'replace', null, e.currentTarget, undefined, { shuffle: true });
      } else if (shBtn) {
        shBtn.remove();
      }
      const smTagAi = $('#smtagai', main);
      if (smTagAi) {
        smTagAi.dataset.empty = songs.length ? '0' : '1';
        smTagAi.hidden = !(aiReady() && songs.length && canTag());
      }
      const bar = $('.stickyhead', main);
      if (playable.length && !bar) stickyHead(d.playlist.name, (el) => playSongs(playable, 0, 'replace', null, el, undefined, { shuffle: false }));
      else if (!playable.length && bar) bar.remove();
    };
    wirePlay();
    const smTagAi = $('#smtagai');
    if (smTagAi) smTagAi.onclick = () => openTagProposalsDialog(songs, {
      scope: 'smart collection',
      title: d.playlist.name,
      onApplied: () => { if (state.view === 'smart' && state.viewArg === sid) return render(); },
      onUndo: () => { if (state.view === 'smart' && state.viewArg === sid) return render(); },
    });
    $('#smedit').onclick = () => setView('smart-edit', sid);
    const sig = navCtl ? navCtl.signal : null;
    const pollSmartPending = (attempt = 0) => {
      if (attempt >= 8 || !isAlive()) return;
      const delayMs = attempt === 0 ? 120 : Math.min(800, 200 * attempt);
      const timer = setTimeout(async () => {
        await waitPollFree(isAlive, selOn, sig);
        if (!isAlive()) return;
        const fresh = await api('GET', `/smart/${encodeURIComponent(sid)}/tracks`).catch(() => null);
        if (!isAlive() || !fresh) return;
        await waitPollFree(isAlive, selOn, sig);
        if (!isAlive()) return;
        const next = drawSmart(fresh);
        const art = $('.hero > .art, .hero .mosaic, .hero .pl-cover', main);
        if (art) art.outerHTML = mosaic(next.covers, d.playlist.name);
        const box = $('#smsongs', main);
        if (box) {
          const rows = $$('.srow', box);
          const mr = main.getBoundingClientRect();
          const anchor = main.scrollTop > 0 ? rows.find((r) => r.getBoundingClientRect().bottom >= mr.top) : null;
          const anchorUri = anchor ? anchor.dataset.suri || anchor.dataset.tid : null;
          const beforeTop = anchor ? anchor.getBoundingClientRect().top : 0;
          box.innerHTML = `<div class="section-head"><h3>Songs</h3></div>${next.songs.length ? songRows(next.songs, { numbers: 'index', badge: true, under: smartRowUnder(next.songs) }) : '<p class="muted small">No song matches these rules right now.</p>'}`;
          if (next.songs.length) { bindSongRows(box, next.songs, {}); enableSelect(box, next.songs); }
          playable = next.playable; songs = next.songs;
          wirePlay();
          const cnt = $('#smcounts', main);
          if (cnt) cnt.textContent = `${countOf(songs.length, 'songs')}${fresh.matched > songs.length ? ` of ${fresh.matched} that match` : ''}${songs.length && playable.length < songs.length ? ` · ${playable.length ? `${playable.length} play here` : 'none can play here right now'}` : ''}${smartWhat ? ` · ${smartWhat}` : ''}`;
          if (anchorUri) {
            const matchSong = next.songs.find((s) => s && (String(s.track_id || '') === anchorUri || s.uri === anchorUri || s.page === anchorUri || (Array.isArray(s.entry_uris) && s.entry_uris.includes(anchorUri))));
            const matchKey = matchSong ? (matchSong.uri || matchSong.page || (matchSong.track_id != null ? String(matchSong.track_id) : anchorUri)) : anchorUri;
            const matchedRow = $$('.srow', box).find((r) => {
              const k = r.dataset.suri || r.dataset.tid;
              return k === anchorUri || k === matchKey;
            });
            if (matchedRow) {
              const delta = matchedRow.getBoundingClientRect().top - beforeTop;
              if (delta) main.scrollTop += delta;
            }
          }
        }
        if (fresh.identity_pending) pollSmartPending(attempt + 1);
      }, delayMs);
      if (sig) sig.addEventListener('abort', () => clearTimeout(timer), { once: true });
    };
    if (d.identity_pending) pollSmartPending(0);
    renderSuggestedSongs({
      box: $('#smsuggest', main),
      kind: 'smart',
      id: sid,
      again,
      isCurrent: isAlive,
      onAdded: () => { if (state.view === 'smart' && state.viewArg === sid) return render(); },
    });
    state.drawnPage = pageKey;
    if (place) place();
  };

  const renderSmartEdit = async (api) => {
    const sid = state.viewArg;
    const pageKey = `smart-edit:${sid}`;
    const again = !!(sid && sid !== 'new' && redrawing(pageKey));
    const navAt = navGen;
    const draft = sid === 'new' && state.smartDraft ? state.smartDraft : null;
    if (sid === 'new') state.smartDraft = null;
    let cur = draft
      ? { name: draft.name || '', reach: draft.reach || 'all', tags: [...(draft.tags || [])], match: draft.match || 'any', tag_albums: draft.tag_albums !== undefined ? !!draft.tag_albums : true, tag_artists: !!draft.tag_artists, rules: [], matches: 'all', sort: 'random', limit: 100, seeds: [], minutes: null, exclude: {} }
      : { name: '', reach: 'me', tags: [], match: 'any', tag_albums: sid === 'new', tag_artists: false, rules: [], matches: 'all', sort: 'random', limit: 100, seeds: [], minutes: null, exclude: {} };
    if (sid && sid !== 'new') {
      const had = smartInPage();
      const act = watchAct(had);
      if (!again) loading();
      try { cur = await api('GET', `/smart/${encodeURIComponent(sid)}`); }
      catch (e) {
        act.stop();
        if (state.view !== 'smart-edit' || state.viewArg !== sid || navGen !== navAt) return;
        showSmartLoadError(e, had, act, smartInPage());
        return;
      }
      act.stop();
    }
    if (state.view !== 'smart-edit' || state.viewArg !== sid || navGen !== navAt) return;
    // (`bookmark` is the API's name for the same rule)
    cur.rules = (Array.isArray(cur.rules) ? cur.rules : []).map((r) => (r.field === 'bookmark' ? { ...r, field: 'favourite' } : r));
    if (!Array.isArray(cur.tags)) cur.tags = [];
    cur.reach = cur.reach || 'me';
    cur.match = cur.match || 'any';
    cur.tag_albums = !!cur.tag_albums;
    cur.tag_artists = !!cur.tag_artists;
    let prevGen = 0; let t = null; let prevAbort = null; let busyEdit = null; let delTimer = null; let moreOpen = null; let drawn = false; const nav = navGen;
    let tagTimer = null; let tagSeq = 0; let tagInFlight = '';
    let seedTimer = null; let seedSeq = 0; let seedInFlight = '';
    let onTagPick = () => {};
    let onSeedPick = () => {};
    if (navCtl) navCtl.signal.addEventListener('abort', () => { clearTimeout(tagTimer); clearTimeout(seedTimer); }, { once: true });
    const runTagSearch = async (q) => {
      if (nav !== navGen || state.view !== 'smart-edit' || state.viewArg !== sid) return;
      const seq = ++tagSeq;
      tagInFlight = q;
      try {
        const res = await api('GET', `/search/tags?prefix=${encodeURIComponent(q)}`);
        if (tagInFlight === q && seq === tagSeq) tagInFlight = '';
        if (seq !== tagSeq || nav !== navGen || state.view !== 'smart-edit' || state.viewArg !== sid) return;
        const live = $('#smtagq', main);
        const hits = $('#smtaghits', main);
        if (!hits || !live || cleanTag(live.value) !== q) return;
        const mine = (res.mine || []).map((x) => ({ label: x.label, note: `Your tag · ${x.count}`, own: true }));
        const others = [...new Set(res.others || [])].filter((l) => !mine.some((m) => m.label === l)).map((l) => ({ label: l, note: 'On Pubky', own: false }));
        const all = [...mine, ...others].filter((x) => !(cur.tags || []).includes(x.label)).slice(0, 10);
        hits.innerHTML = all.length
          ? `<div class="chips" style="margin-top:6px;margin-bottom:0">${all.map((x) => `<button type="button" class="chip ${x.own ? 'on' : ''}" data-smtagpick="${esc(x.label)}" title="${esc(x.note)}">#${esc(x.label)} <span class="count">${esc(x.note)}</span></button>`).join('')}</div>`
          : '';
        $$('[data-smtagpick]', hits).forEach((b) => b.onclick = () => onTagPick(b.dataset.smtagpick));
      } catch {
        if (tagInFlight === q && seq === tagSeq) tagInFlight = '';
        if (seq !== tagSeq || nav !== navGen || state.view !== 'smart-edit' || state.viewArg !== sid) return;
        const hits = $('#smtaghits', main);
        if (hits) hits.innerHTML = '';
      }
    };
    const runSeedSearch = async (q) => {
      if (nav !== navGen || state.view !== 'smart-edit' || state.viewArg !== sid) return;
      const seq = ++seedSeq;
      seedInFlight = q;
      try {
        const r = await api('GET', `/library/search?q=${encodeURIComponent(q)}&limit=5`);
        if (seedInFlight === q && seq === seedSeq) seedInFlight = '';
        if (seq !== seedSeq || nav !== navGen || state.view !== 'smart-edit' || state.viewArg !== sid) return;
        const live = $('#smseedq', main);
        const hits = $('#smseedhits', main);
        if (!hits || !live || live.value.trim() !== q) return;
        const cands = [
          ...(r.artists || []).map((a) => ({ kind: 'artist', id: a.id, label: `${a.name} (artist)` })),
          ...(r.albums || []).map((a) => ({ kind: 'album', id: a.id, label: `${a.title} (album)` })),
          ...(r.genres || []).map((g) => ({ kind: 'genre', id: g.id, label: `${g.name} (genre)` })),
          ...(r.tracks || []).map((tr) => ({ kind: 'track', id: tr.id, label: `${tr.title}${artists(tr) ? ' · ' + artists(tr) : ''}` })),
        ].filter((c) => c.id != null).slice(0, 8);
        hits.innerHTML = cands.map((c, k) => `<button class="list-row clickable" data-smseed="${k}"><div class="grow"><div class="name">${esc(c.label)}</div></div></button>`).join('');
        $$('[data-smseed]', hits).forEach((b) => b.onclick = () => onSeedPick(cands[Number(b.dataset.smseed)]));
      } catch {
        if (seedInFlight === q && seq === seedSeq) seedInFlight = '';
        if (seq !== seedSeq || nav !== navGen || state.view !== 'smart-edit' || state.viewArg !== sid) return;
        const hits = $('#smseedhits', main);
        if (hits) hits.innerHTML = '';
      }
    };
    let myTags = [];
    let paintQuickTags = () => {};
    if (canTag()) {
      api('GET', '/tags').then((res) => {
        if (nav !== navGen || state.view !== 'smart-edit' || state.viewArg !== sid) return;
        const counts = new Map();
        for (const item of (res && res.tags) || []) {
          const l = cleanTag(item && item.label);
          if (l) counts.set(l, (counts.get(l) || 0) + 1);
        }
        myTags = [...counts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([label, count]) => ({ label, count }));
        paintQuickTags();
      }).catch(() => {});
    }

    const usesDetailedRules = () => {
      const ex = cur.exclude || {};
      return (cur.rules && cur.rules.length > 0)
        || (cur.seeds && cur.seeds.length > 0)
        || !!cur.minutes
        || !!(ex.artists && ex.artists.length)
        || !!(ex.genres && ex.genres.length)
        || !!ex.played_within_days
        || !!(ex.tracks && ex.tracks.length)
        || (cur.sort && cur.sort !== 'random')
        || (cur.limit && cur.limit !== 100);
    };

    const draw = (focusSel = null) => {
      clearTimeout(delTimer); delTimer = null;
      const keep = (drawn || again) ? keepPlace(true) : null;
      drawn = true;
      const phone = phoneMode();
      const listener = isListener();
      const openMore = moreOpen !== null ? moreOpen : usesDetailedRules();
      const reach = cur.reach || 'me';
      const tags = cur.tags || [];
      const sortOff = smartSortOff(cur.sort);
      const sorts = SMART_SORTS.filter(([k]) => cur.sort === k || !smartSortOff(k));
      const keptUnused = [
        ...(phone && cur.seeds && cur.seeds.length ? ['seeds'] : []),
        ...(phone && cur.exclude && cur.exclude.genres && cur.exclude.genres.length ? ['excluded genres'] : []),
        ...((phone || listener) && cur.exclude && cur.exclude.played_within_days ? ['recently-played exclusion'] : []),
      ];
      const tagDraft = $('#smtagq', main)?.value || '';
      const seedDraft = $('#smseedq', main)?.value || '';
      main.innerHTML = backBtn('playlists', 'Collections') + pageHead(sid === 'new' ? 'New smart collection' : 'Edit smart collection')
        + `<div class="smartedit"><label class="field"><span>Name</span><input class="input" id="smname" value="${esc(cur.name)}" placeholder="Late-night ambient"></label>
          <div class="field"><span>Songs tagged</span>
            <div class="chips" id="smtags">${tags.map((tg, i) => { const c = tagColour(tg); const st = `--tag-bg:${tagRgba(c, 0.3)};--tag-line:${tagRgba(c, 0.5)}`; return `<span class="ptag own" style="${st}"><span class="ptag-l">${esc(tg)}</span><button type="button" class="chipx" data-smtagrm="${i}" aria-label="Remove ${esc(tg)}" title="Remove">×</button></span>`; }).join('')}<input class="input sm" id="smtagq" value="${esc(tagDraft)}" placeholder="add a tag…" maxlength="20" autocomplete="off" aria-label="Add a tag"><select class="input sm" id="smtagmatch" aria-label="Tag match"><option value="any" ${cur.match !== 'all' ? 'selected' : ''}>any of these tags</option><option value="all" ${cur.match === 'all' ? 'selected' : ''}>all of these tags</option></select></div>
            <div id="smtaghits" class="smtaghits"></div>
            <div id="smtagmine" class="smtaghits"></div>
          </div>
          <div class="field"${reach === 'suggested' ? ' hidden' : ''}><span>Also use tags on</span>
            <div class="smscopes" role="group" aria-label="Also use tags on">
              <label class="smscope"><input type="checkbox" id="smtagalbums" ${cur.tag_albums ? 'checked' : ''}><span>Albums</span></label>
              <label class="smscope"><input type="checkbox" id="smtagartists" ${cur.tag_artists ? 'checked' : ''}><span>Artists</span></label>
            </div>
          </div>
          <div class="field"><span>Tagged by</span>
            <div class="reachopts" role="radiogroup" aria-label="Tagged by">${SMART_REACHES.filter(([val]) => {
              if (phone && sid && sid !== 'new') return reach === 'suggested' ? val === 'suggested' : val !== 'suggested';
              return val !== 'suggested' || offers('suggested-tags');
            }).map(([val, lbl, hint]) => {
              const shownHint = (phone && val === 'me')
                ? 'Your own tags, songs on this phone, and bookmarks'
                : (listener && val === 'me')
                  ? 'Your own tags, this node’s library, and your bookmarks'
                  : hint;
              return `<button type="button" class="reachopt ${reach === val ? 'on' : ''}" role="radio" aria-checked="${reach === val}" data-smreach="${val}"><span class="reach-lbl">${esc(lbl)}</span>${shownHint ? `<span class="reach-hint">${esc(shownHint)}</span>` : ''}</button>`;
            }).join('')}</div>
          </div>
          <details class="smmore" id="smmore"${openMore ? ' open' : ''}>
            <summary>More rules <span class="muted small">${phone ? '(artist, year, bookmark, sort, limit…)' : listener ? '(genre, artist, year, bookmark, sort, limit…)' : '(genre, year, plays, sort, limit…)'}</span></summary>
            <div class="smmore-body">
              ${phone ? '' : `<div class="field"><span>Start from</span><div class="chips" id="smseeds">${(cur.seeds || []).map((sd, i) => `<span class="chip">${esc(sd.label || `${sd.kind} ${sd.id}`)} <button class="icon-btn" data-smseedrm="${i}" aria-label="Remove ${esc(sd.label || sd.kind)}" title="Remove">${icon('close')}</button></span>`).join('')}<input class="input sm" id="smseedq" value="${esc(seedDraft)}" placeholder="a song, artist, album or genre…" autocomplete="off" aria-label="Add a seed"></div><div id="smseedhits" class="list"></div><p class="muted small">With seeds, the collection grows from songs like these (same genres, then the same artists); the rules below then narrow it.</p></div>`}
              <p class="small">Songs that match <select class="input sm" id="smmatch" aria-label="Match"><option value="all" ${cur.matches !== 'any' ? 'selected' : ''}>all</option><option value="any" ${cur.matches === 'any' ? 'selected' : ''}>any</option></select> of these rules:</p>
              <div id="smrules">${cur.rules.map((r, i) => smartRuleRow(r, i)).join('')}</div>
              <button class="btn sm ghost" id="smadd">${icon('plus')} Add a rule</button>
              <div class="toolbar" style="margin-top:12px"><label class="small">Order <select class="input sm" id="smsort">${sorts.map(([k, l]) => `<option value="${k}" ${cur.sort === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label><label class="small">At most <input class="input sm" id="smlimit" type="number" min="1" max="1000" value="${cur.limit || 100}"> songs</label><label class="small">or <input class="input sm" id="smminutes" type="number" min="0" max="6000" value="${cur.minutes || ''}" placeholder="any"> minutes</label></div>
              ${sortOff ? `<p class="muted small smunavail-note" id="smsortnote">${esc(sortOff)}</p>` : ''}
              <div class="toolbar"><label class="small">Leave out artists <input class="input sm" id="smexart" value="${esc(((cur.exclude || {}).artists || []).join(', '))}" placeholder="comma-separated"></label>${phone ? '' : `<label class="small">genres <input class="input sm" id="smexgen" value="${esc(((cur.exclude || {}).genres || []).join(', '))}" placeholder="comma-separated"></label>`}${(phone || listener) ? '' : `<label class="small">songs played in the last <input class="input sm" id="smexdays" type="number" min="0" value="${(cur.exclude || {}).played_within_days || ''}" placeholder="0"> days</label>`}</div>
              ${keptUnused.length ? `<p class="muted small smunavail-note" id="smkeptnote">${esc(`Kept with your collection (not used ${phone ? 'on this phone' : 'for listener accounts'}): ${keptUnused.join(', ')}.`)}</p>` : ''}
            </div>
          </details>
          <div class="toolbar" style="margin-top:12px"><button class="btn primary" id="smsave">${icon('check')} Save</button>${sid !== 'new' ? `<button class="btn danger" id="smdel">${icon('trash')} Delete</button>` : ''}</div></div>
        <section class="section"><div class="section-head"><h3>Preview</h3><span class="muted small" id="smcount"></span></div><div id="smnotes"></div><div id="smprev"><p class="muted small">Add a tag, rule, or seed to see which songs match.</p></div></section>`;
      $('[data-back]', main).onclick = () => goBack('playlists');
      const det = $('#smmore', main);
      if (det) det.ontoggle = () => {
        moreOpen = det.open;
        if (det.open) {
          const sb = $('#smseedq', main);
          const sq = sb ? sb.value.trim() : '';
          const hits = $('#smseedhits', main);
          if (sq.length >= 2 && !(hits && hits.innerHTML) && seedInFlight !== sq) {
            clearTimeout(seedTimer);
            runSeedSearch(sq);
          }
        }
      };
      const readRules = () => $$('[data-smrule]', main).map((row) => {
        const g = (k) => { const el = $(`[data-k="${k}"]`, row); return el ? el.value : undefined; };
        const field = g('field');
        const r = { field, op: g('op') || '' };
        if (field === 'favourite') r.value = g('value') !== 'no';
        else if (['plays', 'last_played'].includes(field)) r.value = Number(g('value') || 0);
        else if (field === 'year') { r.value = Number(g('value') || 0) || null; r.to = Number(g('to') || 0) || null; }
        else r.value = g('value') || '';
        return r;
      });
      const list = (id) => ($(id)?.value || '').split(',').map((x) => x.trim()).filter(Boolean);
      const sync = () => {
        const ex = cur.exclude || {};
        const days = (phone || listener) ? (ex.played_within_days || 0) : (Number($('#smexdays')?.value) || 0);
        const genres = phone ? (ex.genres || []) : list('#smexgen');
        cur = {
          ...cur,
          name: $('#smname').value,
          reach: cur.reach || 'me',
          tags: cur.tags || [],
          match: $('#smtagmatch')?.value || 'any',
          tag_albums: !!$('#smtagalbums')?.checked,
          tag_artists: !!$('#smtagartists')?.checked,
          matches: $('#smmatch')?.value || 'all',
          sort: $('#smsort')?.value || 'random',
          limit: Number($('#smlimit')?.value) || 100,
          minutes: Number($('#smminutes')?.value) || null,
          exclude: {
            artists: list('#smexart'),
            ...(genres.length ? { genres } : {}),
            ...(ex.tracks && ex.tracks.length ? { tracks: ex.tracks } : {}),
            ...(days ? { played_within_days: days } : {}),
          },
          rules: readRules(),
        };
      };
      const filled = () => cur.rules.filter((r) => {
        if (r.field === 'year') return r.value != null || r.to != null;
        return !(typeof r.value === 'string' && !r.value.trim());
      });
      const body = () => ({
        name: cur.name,
        reach: cur.reach || 'me',
        tags: cur.tags || [],
        match: cur.match || 'any',
        tag_albums: !!cur.tag_albums,
        tag_artists: !!cur.tag_artists,
        rules: filled(),
        matches: cur.matches,
        sort: cur.sort,
        limit: cur.limit,
        seeds: cur.seeds || [],
        ...(cur.minutes ? { minutes: cur.minutes } : {}),
        ...(cur.network_limit ? { network_limit: cur.network_limit } : {}),
        ...(Array.isArray(cur.pinned) && cur.pinned.length ? { pinned: cur.pinned } : {}),
        exclude: cur.exclude || {},
      });

      // (more tags than the node takes for these rules: it says so)
      const overTags = (n = (cur.tags || []).length) => {
        const localReach = cur.reach === 'me' || cur.reach === 'suggested';
        const all = !localReach && cur.match === 'all'; const most = localReach ? 20 : all ? 3 : 5;
        if (n > most) toast(`Up to ${most} tags${all ? ' when matching all' : ''}`, 'error');
        return n > most;
      };
      // (focus null: not the text box, which would open a phone's keyboard: the new tag's ×)
      const addTag = (raw, focus = '#smtagq') => {
        // (20 characters as the node counts them: an emoji is one; a comma from a phone's keyboard parts two)
        const some = String(raw || '').split(',').map((x) => [...cleanTag(x)].slice(0, 20).join('')).filter(Boolean);
        if (!some.length) return 'empty';
        sync();
        const fresh = [...new Set(some)].filter((x) => !(cur.tags || []).includes(x));
        if (!fresh.length) {
          clearTimeout(tagTimer); tagSeq++; tagInFlight = '';
          const tb = $('#smtagq', main); if (tb) tb.value = '';
          const hits = $('#smtaghits', main); if (hits) hits.innerHTML = '';
          paintQuickTags();
          return undefined;
        }
        if (overTags(cur.tags.length + fresh.length)) return false;
        clearTimeout(tagTimer); tagSeq++; tagInFlight = '';
        cur.tags = [...cur.tags, ...fresh];
        const tb = $('#smtagq', main); if (tb) tb.value = '';
        draw(focus || `[data-smtagrm="${cur.tags.length - 1}"]`);
        preview();
        return true;
      };
      onTagPick = (lbl) => addTag(lbl, shellMode() === 'phone' && !keyedLast ? null : '#smtagq');
      paintQuickTags = () => {
        const box = $('#smtagmine', main);
        const tb = $('#smtagq', main);
        if (!box) return;
        const has = new Set((cur.tags || []).map(cleanTag));
        const avail = myTags.filter((x) => !has.has(x.label)).slice(0, 8);
        if (!avail.length || (tb && cleanTag(tb.value))) {
          box.innerHTML = '';
          return;
        }
        box.innerHTML = `<div class="chips" style="margin-top:6px;margin-bottom:0"><span class="muted small">Your tags:</span>${avail.map((x) => `<button type="button" class="chip" data-smtagquick="${esc(x.label)}" title="Add #${esc(x.label)} · ${countOf(x.count, 'items')}"><span><span class="tag-plus" aria-hidden="true">+</span>#${esc(x.label)}</span> <span class="count">${esc(x.count)}</span></button>`).join('')}</div>`;
        $$('[data-smtagquick]', box).forEach((b, idx, all) => b.onclick = () => {
          const next = all[idx + 1]?.dataset.smtagquick || all[idx - 1]?.dataset.smtagquick || null;
          const focus = shellMode() === 'phone' && !keyedLast
            ? null
            : next ? `[data-smtagquick="${CSS.escape(next)}"]` : '#smtagq';
          const res = addTag(b.dataset.smtagquick, focus);
          if (res === false && lostFocus()) b.focus({ preventScroll: true });
        });
      };
      $$('[data-smtagrm]', main).forEach((b) => b.onclick = () => {
        const i = Number(b.dataset.smtagrm);
        sync();
        cur.tags.splice(i, 1);
        draw(cur.tags.length ? `[data-smtagrm="${Math.min(i, cur.tags.length - 1)}"]` : '#smtagq');
        preview();
      });
      const tagBox = $('#smtagq', main);
      const tagHits = $('#smtaghits', main);
      if (tagBox) {
        tagBox.enterKeyHint = 'done';
        tagBox.onkeydown = (e) => {
          if (e.isComposing || e.keyCode === 229) return; // (Enter ends a word of an input method)
          if (e.key === 'Enter' && e.repeat) { e.preventDefault(); return; }
          if (escKey(e) && (tagBox.value || (tagHits && tagHits.innerHTML))) {
            e.preventDefault(); e.stopPropagation();
            clearTimeout(tagTimer); tagSeq++; tagInFlight = '';
            tagBox.value = '';
            if (tagHits) tagHits.innerHTML = '';
            paintQuickTags();
            return;
          }
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            if (addTag(tagBox.value) === 'empty' && e.key === 'Enter') { toast('Enter a tag', 'error'); tagBox.focus({ preventScroll: true }); }
          }
        };
        tagBox.oninput = () => {
          clearTimeout(tagTimer);
          if (tagBox.value.includes(',')) {
            if (addTag(tagBox.value) === 'empty') { tagSeq++; tagInFlight = ''; tagBox.value = ''; if (tagHits) tagHits.innerHTML = ''; paintQuickTags(); }
            return;
          }
          paintQuickTags();
          const q = cleanTag(tagBox.value);
          if (!q) { tagSeq++; tagInFlight = ''; tagHits.innerHTML = ''; return; }
          tagTimer = setTimeout(() => runTagSearch(q), 180);
        };
      }
      $$('[data-smreach]', main).forEach((b, k, all) => {
        b.onclick = () => { sync(); cur.reach = b.dataset.smreach; overTags(); draw(`[data-smreach="${b.dataset.smreach}"]`); preview(); };
        b.onkeydown = (e) => {
          const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
          if (!step) return;
          e.preventDefault();
          const next = all[(k + step + all.length) % all.length];
          sync(); cur.reach = next.dataset.smreach; overTags(); draw(`[data-smreach="${cur.reach}"]`); preview();
        };
      });

      onSeedPick = (cand) => {
        clearTimeout(seedTimer);
        seedSeq++;
        seedInFlight = '';
        sync();
        cur.seeds = [...(cur.seeds || []), cand];
        const sb = $('#smseedq', main); if (sb) sb.value = '';
        draw(shellMode() === 'phone' && !keyedLast ? `[data-smseedrm="${cur.seeds.length - 1}"]` : '#smseedq');
        preview();
      };
      const seedBox = $('#smseedq', main);
      if (seedBox) {
        seedBox.onkeydown = (e) => {
          if (!escKey(e)) return;
          const hits = $('#smseedhits', main);
          if (!seedBox.value && !(hits && hits.innerHTML)) return;
          e.preventDefault(); e.stopPropagation();
          clearTimeout(seedTimer); seedSeq++; seedInFlight = '';
          seedBox.value = '';
          if (hits) hits.innerHTML = '';
        };
        seedBox.oninput = () => {
          clearTimeout(seedTimer);
          const q = seedBox.value.trim();
          const curHits = $('#smseedhits', main);
          if (q.length < 2) { seedSeq++; seedInFlight = ''; if (curHits) curHits.innerHTML = ''; return; }
          seedTimer = setTimeout(() => runSeedSearch(q), 250);
        };
      }
      $$('[data-smseedrm]', main).forEach((b) => b.onclick = () => { const i = Number(b.dataset.smseedrm); sync(); cur.seeds.splice(i, 1); draw(cur.seeds.length ? `[data-smseedrm="${Math.min(i, cur.seeds.length - 1)}"]` : '#smseedq'); preview(); });

      const runPreview = async (refocus = false) => {
        if (state.view !== 'smart-edit' || !$('#smname')) return;
        sync();
        const box = $('#smprev'); const notes = $('#smnotes'); const cnt = $('#smcount');
        if (!box) return;
        const pg = ++prevGen;
        if (!(cur.tags || []).length && !filled().length && !(cur.seeds || []).length && !(cur.pinned || []).length) {
          box.innerHTML = '<p class="muted small">Add a tag, rule, or seed to see which songs match.</p>';
          if (notes) notes.innerHTML = '';
          if (cnt) cnt.textContent = '';
          return;
        }
        const had = refocus && box.contains(document.activeElement);
        const act = had ? watchAct(true) : null;
        const ac = prevAbort = new AbortController();
        if (cnt) cnt.textContent = '';
        if (notes) notes.innerHTML = '';
        box.innerHTML = '<p class="muted small">Looking for matching songs…</p>';
        const libGen = state.libGen || 0;
        try {
          const r = await api('POST', '/smart/preview', { ...body(), limit: Math.min(cur.limit, 20) }, { signal: ac.signal });
          if (pg !== prevGen || state.view !== 'smart-edit' || !$('#smname')) return;
          const noteBits = [];
          if (r.unchecked) noteBits.push(`<p class="muted small" id="smuncheck">${countOf(r.unchecked, 'songs')} left out because a rule cannot be checked on them.</p>`);
          if (r.network_note) noteBits.push(`<p class="muted small">${esc(r.network_note)}</p>`);
          if (notes) notes.innerHTML = noteBits.join('');
          if (cnt) cnt.textContent = `${countOf(r.matched, 'songs')} ${r.matched === 1 ? 'matches' : 'match'}${r.unchecked ? ` · ${countOf(r.unchecked, 'songs')} left out` : ''}`;
          const songs = smartSongsOf(r, libGen);
          box.innerHTML = songs.length ? songRows(songs, { numbers: 'index', badge: true, under: smartRowUnder(songs) }) : '<p class="muted small">No song matches yet.</p>';
          if (songs.length) bindSongRows(box, songs, {});
          if (had && !(act && act.acted()) && lostFocus()) {
            const to = $('[data-srow] [data-smore], [data-srow] [data-cmore]', box) || $('#smsave', main);
            if (to) to.focus({ preventScroll: true });
          }
        } catch (e) {
          if (e && e.name === 'AbortError') return;
          if (ac.signal.aborted || pg !== prevGen || state.view !== 'smart-edit' || !$('#smname')) return;
          if (cnt) cnt.textContent = '';
          if (notes) notes.innerHTML = '';
          box.innerHTML = failedHtml(e, 'smprevretry');
          const rb = $('#smprevretry', box);
          if (rb) {
            rb.onkeydown = noRepeat;
            rb.onclick = () => preview(true);
            if (had && !(act && act.acted()) && lostFocus()) rb.focus({ preventScroll: true });
          }
        } finally {
          if (act) act.stop();
        }
      };
      const preview = (now = false) => {
        clearTimeout(t);
        if (prevAbort) { prevAbort.abort(); prevAbort = null; }
        if (now) { runPreview(true); return; }
        t = setTimeout(() => runPreview(false), 350);
      };
      main.oninput = (e) => { if (state.view !== 'smart-edit') { main.oninput = null; return; } if (e.target.closest('.smartedit') && e.target.id !== 'smtagq' && e.target.id !== 'smname' && e.target.id !== 'smseedq') preview(); };
      main.onchange = (e) => {
        if (state.view !== 'smart-edit') { main.onchange = null; return; }
        if (!e.target.closest('.smartedit') || e.target.id === 'smtagq' || e.target.id === 'smname' || e.target.id === 'smseedq') return;
        if (e.target.id === 'smtagmatch') { sync(); overTags(); }
        if (e.target.dataset && e.target.dataset.k === 'field') {
          sync();
          const i = Number(e.target.closest('[data-smrule]').dataset.smrule);
          cur.rules[i] = { field: e.target.value, op: SMART_FIELDS[e.target.value].ops[0][0], value: '' };
          draw(`[data-smrule="${i}"] [data-k="field"]`);
        }
        preview();
      };
      $('#smadd').onclick = () => { sync(); cur.rules.push({ field: phoneMode() ? 'artist' : 'genre', op: 'contains', value: '' }); moreOpen = true; draw(`[data-smrule="${cur.rules.length - 1}"] [data-k="field"]`); };
      $$('[data-smrm]', main).forEach((b) => b.onclick = () => { const i = Number(b.dataset.smrm); sync(); cur.rules.splice(i, 1); draw(cur.rules.length ? `[data-smrule="${Math.min(i, cur.rules.length - 1)}"] [data-smrm]` : '#smadd'); preview(); });
      $('.smartedit', main).onkeydown = (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target.closest('[data-smrm], [data-smseedrm], [data-smtagrm], #smadd')) e.preventDefault(); };
      const noRepeat = (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault(); };
      const editor = () => nav === navGen && state.view === 'smart-edit' && state.viewArg === sid;
      const lockEdit = (lock, skip = null) => {
        if (!lock) busyEdit = null;
        if (!editor()) return;
        for (const s of ['#smsave', '#smdel']) {
          const b = $(s, main);
          if (!b || b === skip) continue;
          if (lock) {
            if (busyEdit && s === busyEdit.sel) {
              if (!BUSY.has(b)) busy(b, () => busyEdit.p.catch(() => {}), { type: 'redrawn', at: busyEdit.at });
            } else {
              b.setAttribute('aria-disabled', 'true');
              b.setAttribute('aria-busy', 'true');
              b.classList.add('is-busy');
            }
          } else {
            b.removeAttribute('aria-disabled');
            b.removeAttribute('aria-busy');
            b.classList.remove('is-busy', 'is-spinning');
          }
        }
      };
      if (busyEdit) lockEdit(true);
      const failEdit = (e, sel, had, wa) => {
        toast(e.message, 'error');
        lockEdit(false);
        const b = editor() && had && !(wa && wa.acted()) && lostFocus() && $(sel, main);
        if (b) b.focus({ preventScroll: true });
      };
      const saveBtn = $('#smsave');
      saveBtn.onkeydown = noRepeat;
      saveBtn.onclick = () => {
        if (busyEdit) return;
        // A tag typed and not yet added is meant too
        if ($('#smtagq').value.trim()) {
          const added = addTag($('#smtagq').value, null);
          if (added === false) { $('#smtagq').focus(); return; }
          if (added !== true) { clearTimeout(tagTimer); tagSeq++; tagInFlight = ''; $('#smtagq').value = ''; const hits = $('#smtaghits', main); if (hits) hits.innerHTML = ''; }
          $('#smsave').focus({ preventScroll: true });
        }
        sync();
        if (!cur.name.trim()) { toast('Give it a name', 'error'); $('#smname').focus(); return; }
        if (overTags()) { $('#smtagq').focus(); return; }
        if (cur.reach !== 'me' && !(cur.tags || []).length) {
          toast(cur.reach === 'suggested' ? 'Suggested tags need at least one tag' : 'Tags from the network need at least one tag', 'error');
          $('#smtagq', main)?.focus();
          return;
        }
        if (!(cur.tags || []).length && !filled().length && !(cur.seeds || []).length && !(cur.pinned || []).length) {
          toast('A smart collection needs at least one tag, rule, or seed', 'error');
          const blankRule = $('#smmore', main)?.open && $$('[data-smrule]', main).map((row) => {
            const v = $('[data-k="value"]', row);
            const to = $('[data-k="to"]', row);
            if (!v) return null;
            return !String(v.value || '').trim() && (!to || !String(to.value || '').trim()) ? v : null;
          }).find(Boolean);
          (blankRule || $('#smtagq', main))?.focus();
          return;
        }
        const liveBtn = $('#smsave');
        const had = document.activeElement === liveBtn;
        const wa = had ? watchAct(true, '#smsave') : null;
        clearTimeout(delTimer); delTimer = null;
        const delBtn = $('#smdel', main);
        if (delBtn && delBtn.dataset.armed) { delete delBtn.dataset.armed; delBtn.innerHTML = `${icon('trash')} Delete`; }
        const p = (async () => {
          try {
            const saved = sid === 'new' ? await api('POST', '/smart', body()) : await api('PUT', `/smart/${encodeURIComponent(sid)}`, body());
            const stayedAway = !editor();
            const onSaved = stayedAway && saved && saved.id && state.view === 'smart' && String(state.viewArg) === String(saved.id);
            const openSmart = stayedAway && !onSaved && saved && saved.id
              ? { label: 'Open collection', run: () => setView('smart', saved.id) }
              : null;
            toast(`Saved “${saved.name}”`, '', openSmart); // (busyEdit stays: the editor stands until Back has come, and saves no second time)
            if (!stayedAway) {
              // Replace the new-collection editor so Back returns to where it was opened (never the empty form);
              // when editing an existing one from its page, pop back to that page instead of stacking a duplicate.
              if (sid !== 'new' && saved.id === sid && navDepth > 0 && history.state?.fromPath === pathFor('smart', saved.id)) goBack('playlists');
              else setView('smart', saved.id, 'replace');
            } else if (onSaved || state.view === 'playlists') {
              render();
            }
          } catch (e) { failEdit(e, '#smsave', had, wa); } finally { if (wa) wa.stop(); }
        })();
        busyEdit = { sel: '#smsave', p, at: Date.now() };
        lockEdit(true, liveBtn === saveBtn ? saveBtn : null);
        return p;
      };
      const del = $('#smdel');
      if (del) {
        del.onkeydown = noRepeat;
        del.onclick = () => {
          if (busyEdit) return;
          if (!del.dataset.armed) {
            del.dataset.armed = '1';
            del.innerHTML = `${icon('trash')} Really delete?`;
            clearTimeout(delTimer);
            delTimer = setTimeout(() => {
              delTimer = null;
              if (editor() && del.isConnected && del.dataset.armed && !busyEdit) {
                delete del.dataset.armed;
                del.innerHTML = `${icon('trash')} Delete`;
              }
            }, 3000);
            return;
          }
          clearTimeout(delTimer); delTimer = null;
          const had = document.activeElement === del;
          const wa = had ? watchAct(true, '#smdel') : null;
          const p = (async () => {
            try {
              await api('DELETE', `/smart/${encodeURIComponent(sid)}`);
              toast('Smart collection deleted');
              if (editor()) {
                if (navDepth > 0 && history.state?.fromPath === pathFor('smart', sid)) {
                  deletedSmartPop = { id: String(sid), at: Date.now() };
                  goBack('playlists');
                } else {
                  setView('playlists', undefined, 'replace');
                }
              }
              else if (state.view === 'playlists') render();
              else if (state.view === 'smart' && String(state.viewArg) === String(sid)) leaveDeletedSmart();
            }
            catch (e) {
              if (del.isConnected) { delete del.dataset.armed; del.innerHTML = `${icon('trash')} Delete`; }
              failEdit(e, '#smdel', had, wa);
            } finally { if (wa) wa.stop(); }
          })();
          busyEdit = { sel: '#smdel', p, at: Date.now() };
          lockEdit(true, del);
          return p;
        };
      }
      paintQuickTags();
      const tq = tagBox ? cleanTag(tagBox.value) : '';
      if (tq && tagInFlight !== tq) { clearTimeout(tagTimer); runTagSearch(tq); }
      const sq = seedBox && openMore ? seedBox.value.trim() : '';
      if (sq.length >= 2 && seedInFlight !== sq) { clearTimeout(seedTimer); runSeedSearch(sq); }
      preview();
      if (sid && sid !== 'new') state.drawnPage = pageKey;
      if (keep) keep();
      if (focusSel) { const to = $(focusSel, main); if (to) to.focus({ preventScroll: true }); }
    };
    draw();
  };
