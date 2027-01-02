// AI assistant + non-AI library review: Home one-time offer banner and /ideas page.
  const AI_REVIEW_DISCLOSURE_SHORT = () => 'Sends your library counts, genres, decades, top artists, incomplete albums, sample untagged song details, and your tag spellings.';

  const AI_REVIEW_OFFER_MS = 4000;

  const invalidateAiReviewCache = () => {
    state.aiReviewCache = null;
    state.aiReviewOfferCache = null;
    if (state.aiReviewOfferCtrl) { try { state.aiReviewOfferCtrl.abort(); } catch {} state.aiReviewOfferCtrl = null; }
    state.aiReviewOfferReq = null;
    state.aiReviewOfferSeq = (state.aiReviewOfferSeq || 0) + 1;
  };

  const reviewTrackCover = (item) => {
    if (!item) return '';
    const img = safeImg(item.image);
    if (img) return img;
    if (item.album_id != null && item.album_id !== '') {
      return `/v1/library/albums/${encodeURIComponent(item.album_id)}/cover`;
    }
    return '';
  };

  const formatSampleTracks = (tracks) => {
    const list = Array.isArray(tracks) ? tracks.slice(0, 3) : [];
    return list
      .map((t) => (t.artist ? `${t.artist} · ${t.title}` : t.title))
      .filter(Boolean)
      .join(' · ');
  };

  const ruleSignature = (rules) => {
    if (!rules || typeof rules !== 'object') return '';
    const reach = String(rules.reach || 'me').trim().toLowerCase();
    const tags = [...new Set((Array.isArray(rules.tags) ? rules.tags : [])
      .map((t) => String(t || '').trim().replace(/^#+/, '').toLowerCase())
      .filter(Boolean))].sort();
    const tm = tags.length <= 1 ? 'any' : (rules.match === 'all' ? 'all' : 'any');
    const preds = (Array.isArray(rules.rules) ? rules.rules : []).map((r) => {
      const f = String(r.field || '').trim().toLowerCase();
      const op = String(r.op || '').trim().toLowerCase();
      const v = r.value == null ? '' : String(r.value).trim().toLowerCase();
      const to = r.to == null ? '' : String(r.to).trim().toLowerCase();
      return `${f}:${op}:${v}:${to}`;
    }).sort();
    const matches = preds.length <= 1 ? 'all' : (rules.matches === 'any' ? 'any' : 'all');
    if (!tags.length && !preds.length) return '';
    return `${reach}|tags:${tags.join(',')}|tm:${tm}|ta:${!!rules.tag_albums}|tr:${!!rules.tag_artists}|m:${matches}|r:${preds.join(';')}`;
  };

  const tagGroupSummary = (tg) => {
    const seen = new Set();
    const labels = [];
    for (const it of (Array.isArray(tg && tg.items) ? tg.items : [])) {
      for (const p of (Array.isArray(it && it.proposed) ? it.proposed : [])) {
        const lbl = String((p && p.label) || '').trim().replace(/^#+/, '');
        if (!lbl) continue;
        const low = lbl.toLowerCase();
        if (!seen.has(low)) {
          seen.add(low);
          labels.push(lbl);
        }
      }
    }
    if (labels.length) {
      const shown = labels.slice(0, 4).map((l) => `#${l}`).join(' ');
      return labels.length > 4 ? `${shown} (+${labels.length - 4} more)` : shown;
    }
    const r = String((tg && tg.reason) || '').trim();
    return /^Uses your tag spelling$/i.test(r) ? '' : r;
  };

  const songSetSignature = (items) => {
    const keys = [...new Set((Array.isArray(items) ? items : []).map((it) => {
      if (!it) return '';
      if (it.track_id != null) return `id:${it.track_id}`;
      if (it.uri) return `uri:${String(it.uri).trim().toLowerCase().replace(/\/+$/, '')}`;
      return '';
    }).filter(Boolean))].sort();
    return keys.join('|');
  };

  const restoreAiBannerFocus = (box, hadInRev, hadId) => {
    if (!hadInRev || !box.isConnected || box.closest('[inert]')) return;
    if (!box.hidden && box.contains(document.activeElement)) return;
    if (hadId && !box.hidden) {
      const same = $(`#${hadId}`, box);
      if (same && !same.hidden && !same.disabled && same.getClientRects().length > 0 && !same.closest('[inert]')) {
        same.focus({ preventScroll: true });
        if (document.activeElement === same) return;
      }
    }
    if (!lostFocus()) return;
    const to = ['#h-ask', '#hedit'].map((s) => $(s, main)).find((el) => el && !el.hidden && !el.disabled && el.getClientRects().length > 0 && !el.closest('[inert]'));
    if (to) to.focus({ preventScroll: true });
    else if (typeof focusPage === 'function') focusPage();
  };

  const mountAiReviewBanner = (box) => {
    if (!box) return;
    const clearBanner = () => {
      if (!box.isConnected) return;
      const active = document.activeElement;
      const hadInRev = !!(active && box.contains(active) && !box.closest('[inert]'));
      const hadId = hadInRev && active.id ? active.id : null;
      box.innerHTML = '';
      box.hidden = true;
      restoreAiBannerFocus(box, hadInRev, hadId);
    };
    if (!aiReady()) {
      clearBanner();
      return;
    }
    const drawBanner = (rev) => {
      if (!box.isConnected) return;
      if (!aiReady() || !rev || !rev.offer_review || rev.dismissed) {
        clearBanner();
        return;
      }
      const sum = rev.summary || {};
      const songN = sum.tracks ?? sum.track_count ?? 0;
      const albumN = sum.albums ?? sum.album_count ?? 0;
      const sig = `${songN}:${albumN}`;
      const existing = $('#aireview-banner', box);
      if (existing && !box.hidden && existing.dataset.sig === sig) return;
      const active = document.activeElement;
      const hadInRev = !!(active && box.contains(active) && !box.closest('[inert]'));
      const hadId = hadInRev && active.id ? active.id : null;
      box.hidden = false;
      box.innerHTML = `<section class="section fadein" id="aireview-banner" data-sig="${sig}">`
        + `<div class="card ai-review-card">`
        + `<div class="section-head"><h3>${icon('ai')} Want me to go through your music?</h3></div>`
        + `<p class="muted small">Looks over ${countOf(songN, 'songs')} across ${countOf(albumN, 'albums')} to suggest collections, tag groups in your style, and missing songs near your albums. ${esc(AI_REVIEW_DISCLOSURE_SHORT())}</p>`
        + `<div class="ai-actions">`
        + `<button class="btn primary sm" type="button" id="aireview-go">${icon('ai')} Yes, take a look</button>`
        + `<button class="btn ghost sm" type="button" id="aireview-no">Not now</button>`
        + `</div></div></section>`;
      const goBtn = $('#aireview-go', box);
      if (goBtn) goBtn.onclick = () => {
        state.aiLibraryAutoRun = true;
        setView('ideas');
      };
      const noBtn = $('#aireview-no', box);
      if (noBtn) noBtn.onclick = (ev) => busy(noBtn, async () => {
        await api('POST', '/ai/library-review/dismiss');
        const nextDismissed = { offer_review: false, dismissed: true };
        state.aiReviewOfferCache = state.aiReviewOfferCache
          ? { ...state.aiReviewOfferCache, ...nextDismissed }
          : nextDismissed;
        if (state.aiReviewCache) {
          state.aiReviewCache.dismissed = true;
          state.aiReviewCache.offer_review = false;
        }
        clearBanner();
        toast('Got it, won’t ask again until enough new music arrives.');
      }, ev);
      restoreAiBannerFocus(box, hadInRev, hadId);
    };

    const cached = state.aiReviewOfferCache || state.aiReviewCache;
    if (cached) {
      drawBanner(cached);
      return;
    }
    if (!state.aiReviewOfferReq) {
      const seq = (state.aiReviewOfferSeq = (state.aiReviewOfferSeq || 0) + 1);
      const ac = new AbortController();
      state.aiReviewOfferCtrl = ac;
      const cut = setTimeout(() => ac.abort(new Error('offer timeout')), AI_REVIEW_OFFER_MS);
      state.aiReviewOfferReq = api('GET', '/ai/library-review?offer=1', undefined, { signal: ac.signal })
        .then((rev) => {
          if (seq !== state.aiReviewOfferSeq || signedOut() || isOffline()) return null;
          state.aiReviewOfferCache = rev;
          return rev;
        })
        .catch(() => null)
        .finally(() => {
          clearTimeout(cut);
          if (seq === state.aiReviewOfferSeq) {
            if (state.aiReviewOfferCtrl === ac) state.aiReviewOfferCtrl = null;
            state.aiReviewOfferReq = null;
          }
        });
    }
    const req = state.aiReviewOfferReq;
    const reqSeq = state.aiReviewOfferSeq;
    if (box._aiOfferReq === req) return;
    box._aiOfferReq = req;
    req.then((rev) => {
      if (box._aiOfferReq === req) box._aiOfferReq = null;
      if (reqSeq !== state.aiReviewOfferSeq) return;
      if (!rev) { clearBanner(); return; }
      drawBanner(rev);
    });
  };

  const renderIdeasPage = async (main, apiCall = api, opts = null) => {
    const reqGen = navGen;
    const focusInfo = opts && opts.focus ? opts.focus : null;
    const focusRetry = !!(opts && opts.focusRetry && (opts.focusRetryGen == null || opts.focusRetryGen === reqGen));
    const restoreOk = () => !!(focusInfo && focusInfo.had && !(focusInfo.act && focusInfo.act.acted()) && focusInfo.gen === navGen && state.view === 'ideas' && lostFocus());
    const stopFocus = () => { if (focusInfo && focusInfo.act) focusInfo.act.stop(); };
    const again = redrawing('ideas') && !(focusInfo && focusInfo.kind === 'retry') && !!$('#ideas-body', main);
    const inBody = () => !!(again && $('#ideas-body', main)?.contains(document.activeElement));
    const hadInBody = !focusInfo && inBody();
    const bodyAct = watchAct(hadInBody || focusRetry);

    if (!again) {
      main.innerHTML = backBtn('playlists', 'Collections')
        + pageHead('Library ideas')
        + `<div id="ideas-body"><div class="ai-loading" role="status"><span class="spin" aria-hidden="true"></span><span>Checking your library…</span></div></div>`;

      const bindBack = () => {
        const bb = $('[data-back]', main);
        if (bb) bb.onclick = () => goBack('playlists');
      };
      bindBack();
    }

    let rev;
    try {
      rev = await apiCall('GET', '/ai/library-review');
      state.aiReviewCache = rev;
    } catch (er) {
      bodyAct.stop();
      if (reqGen !== navGen || state.view !== 'ideas') { stopFocus(); return; }
      const stillInBody = inBody();
      state.drawnPage = null;
      if (state.placeHold) state.placeHold();
      const bodyEl = $('#ideas-body', main);
      if (bodyEl) {
        bodyEl.innerHTML = `<div class="notice warn retry" role="alert">${esc((er && er.message) || 'Could not inspect library.')} <button class="btn sm ghost" type="button" id="ideas-retry">Try again</button></div>`;
        const rb = $('#ideas-retry', bodyEl);
        if (rb) {
          rb.onclick = () => {
            const had = document.activeElement === rb;
            const act = watchAct(had, '#ideas-retry');
            return renderIdeasPage(main, apiCall, { focus: { had, act, gen: navGen, kind: 'retry' } });
          };
          if (restoreOk() || (focusRetry && !bodyAct.acted() && (lostFocus() || !inBody())) || (!focusInfo && (stillInBody || (hadInBody && !bodyAct.acted())) && lostFocus())) rb.focus({ preventScroll: true });
        }
      }
      stopFocus();
      return;
    }
    bodyAct.stop();
    if (reqGen !== navGen || state.view !== 'ideas') { stopFocus(); return; }

    const sum = rev.summary || {};
    const songN = sum.tracks ?? sum.track_count ?? 0;
    const albumN = sum.albums ?? sum.album_count ?? 0;
    const artistN = sum.artists ?? sum.artist_count ?? 0;
    const sumTags = sum.tags || sum.top_tags || [];
    const sumGenres = sum.genres || sum.top_genres || [];
    const sumDecades = sum.decades || [];

    const dismissedSet = new Set(
      (Array.isArray(rev.dismissed_items) ? rev.dismissed_items : []).map((k) => String(k).toLowerCase()),
    );
    const keyOf = (item, fallbackPrefix, fallbackName) => String(
      (item && item.dismiss_key) || `${fallbackPrefix}:${String(fallbackName || '').toLowerCase()}`,
    ).toLowerCase();

    const groups = (Array.isArray(rev.groups) ? rev.groups : [])
      .filter((g) => !dismissedSet.has(keyOf(g, g.kind || 'group', g.title)));
    const missingAlbums = (Array.isArray(rev.missing_albums) ? rev.missing_albums : [])
      .filter((a) => !dismissedSet.has(keyOf(a, 'missing_album', `${a.album_id ?? ''}:${a.album_title}`)));
    const untaggedGroups = (Array.isArray(rev.untagged_groups) ? rev.untagged_groups : [])
      .filter((u) => !dismissedSet.has(keyOf(u, 'untagged', u.title)));

    const groupRuleSigs = new Set(groups.map((g) => ruleSignature(g.suggested_rules)).filter(Boolean));
    const untaggedSongSigs = new Set(untaggedGroups.map((u) => songSetSignature(u.tracks)).filter(Boolean));
    const peerKeysBySig = new Map();
    const addPeerKey = (sig, k) => {
      if (!sig || !k) return;
      if (!peerKeysBySig.has(sig)) peerKeysBySig.set(sig, new Set());
      peerKeysBySig.get(sig).add(k);
    };
    groups.forEach((g) => addPeerKey(`rule:${ruleSignature(g.suggested_rules)}`, keyOf(g, g.kind || 'group', g.title)));
    untaggedGroups.forEach((u) => addPeerKey(`songs:${songSetSignature(u.tracks)}`, keyOf(u, 'untagged', u.title)));
    if (state.aiLibraryResult) {
      (state.aiLibraryResult.collections || []).forEach((c) => addPeerKey(`rule:${ruleSignature(c.rules)}`, keyOf(c, 'ai_col', c.title)));
      (state.aiLibraryResult.tag_groups || []).forEach((t) => addPeerKey(`songs:${songSetSignature(t.items)}`, keyOf(t, 'ai_tag', t.title)));
    }

    // Build cover lookup by track_id / uri for AI cards that reference review tracks
    const trackCoverIndex = new Map();
    const indexTracks = (list) => {
      if (!Array.isArray(list)) return;
      for (const t of list) {
        const cov = reviewTrackCover(t);
        if (!cov) continue;
        if (t.track_id != null) trackCoverIndex.set(`id:${t.track_id}`, cov);
        if (t.uri) trackCoverIndex.set(`uri:${String(t.uri).toLowerCase()}`, cov);
      }
    };
    groups.forEach((g) => indexTracks(g.tracks));
    untaggedGroups.forEach((u) => indexTracks(u.tracks));
    const lookupItemCover = (item) => {
      const direct = reviewTrackCover(item);
      if (direct) return direct;
      if (!item) return '';
      if (item.track_id != null && trackCoverIndex.has(`id:${item.track_id}`)) {
        return trackCoverIndex.get(`id:${item.track_id}`);
      }
      if (item.uri && trackCoverIndex.has(`uri:${String(item.uri).toLowerCase()}`)) {
        return trackCoverIndex.get(`uri:${String(item.uri).toLowerCase()}`);
      }
      return '';
    };

    const topChips = [
      ...sumTags.slice(0, 5).map((x) => ({ label: `#${x.name}`, count: x.count, kind: 'tag', name: x.name })),
      ...sumGenres.slice(0, 4).map((x) => ({ label: x.name, count: x.count, kind: 'genre', name: x.name })),
      ...sumDecades.slice(0, 4).map((x) => ({ label: x.label, count: x.count, kind: 'decade', name: x.label })),
    ];

    const canSaveCol = (can('collections') || can('owner_music')) && offers('collections');
    const canSaveSmart = (can('collections') || can('owner_music')) && offers('collections');

    const groupCard = (g, idx) => {
      const tracks = Array.isArray(g.tracks) ? g.tracks : [];
      const uris = tracks.map((t) => t.uri).filter(Boolean);
      const isSmart = Boolean(g.suggested_rules && canSaveSmart);
      const cardCount = isSmart ? (g.count ?? uris.length) : uris.length;
      const rulesLimit = isSmart ? (g.suggested_rules.limit || 1000) : 0;
      const cappedNote = isSmart && rulesLimit && cardCount > rulesLimit ? ` · Keeps up to ${fmtCount(rulesLimit)} songs` : '';
      const samples = formatSampleTracks(tracks);
      const cover = reviewTrackCover(tracks[0]);
      const dKey = keyOf(g, g.kind || 'group', g.title);
      const sig = ruleSignature(g.suggested_rules);
      return `<article class="card ideas-item-card" data-ideagroup="${idx}">`
        + `<div class="ideas-item-head">${aiCoverHtml(g.title, cover)}<div class="grow"><div class="name">${esc(g.title)}</div><div class="sub">${esc(g.reason)}${isSmart ? ` · Stays up to date${esc(cappedNote)}` : ''}</div></div><span class="pill">${countOf(cardCount, 'songs')}</span></div>`
        + (samples ? `<p class="muted small ideas-samples">${esc(samples)}</p>` : '')
        + `<div class="ai-actions ideas-item-actions">`
        + (isSmart ? `<button class="btn sm primary" type="button" data-groupsmart="${idx}">${icon('playlist')} Save collection</button>` : '')
        + (!isSmart && canSaveCol && uris.length ? `<button class="btn sm primary" type="button" data-groupsave="${idx}">${icon('playlist')} Save collection</button>` : '')
        + `<button class="btn sm ghost" type="button" data-ideanotthis="${esc(dKey)}"${sig ? ` data-ideasig="${esc(`rule:${sig}`)}"` : ''}>Not this</button>`
        + `</div></article>`;
    };

    const missingAlbumRow = (a) => {
      const cover = reviewTrackCover(a);
      const dKey = keyOf(a, 'missing_album', `${a.album_id ?? ''}:${a.album_title}`);
      return `<div class="list-row ideas-album-row">`
        + `${aiCoverHtml(a.album_title, cover)}`
        + `<div class="grow"><div class="name">${esc(a.album_title)}</div><div class="sub">${esc(a.artist || 'Unknown artist')} · ${esc(a.reason)}</div></div>`
        + `<div class="ai-actions">`
        + (a.album_id != null ? `<button class="btn sm" type="button" data-openalbum="${esc(String(a.album_id))}">Open album</button>` : '')
        + `<button class="btn sm ghost" type="button" data-ideanotthis="${esc(dKey)}">Not this</button>`
        + `</div></div>`;
    };

    const untaggedRow = (u, idx) => {
      const tracks = Array.isArray(u.tracks) ? u.tracks : [];
      const samples = formatSampleTracks(tracks);
      const cover = reviewTrackCover(tracks[0]);
      const dKey = keyOf(u, 'untagged', u.title);
      const sig = songSetSignature(tracks);
      return `<article class="card ideas-item-card" data-untagged="${idx}">`
        + `<div class="ideas-item-head">${aiCoverHtml(u.title, cover)}<div class="grow"><div class="name">${esc(u.title)}</div><div class="sub">${esc(u.reason)}</div></div><span class="pill">${countOf(tracks.length || u.count || 0, 'songs')}</span></div>`
        + (samples ? `<p class="muted small ideas-samples">${esc(samples)}</p>` : '')
        + `<div class="ai-actions ideas-item-actions">`
        + (canTag() ? `<button class="btn sm primary" type="button" data-untaggedai="${idx}" ${aiReady() ? '' : 'hidden'}>${icon('ai')} Tag these</button>` : '')
        + (canTag() ? `<button class="btn sm" type="button" data-untaggedman="${idx}">${icon('tag')} Tag…</button>` : '')
        + `<button class="btn sm ghost" type="button" data-ideanotthis="${esc(dKey)}"${sig ? ` data-ideasig="${esc(`songs:${sig}`)}"` : ''}>Not this</button>`
        + `</div></article>`;
    };

    const summaryHtml = `<section class="section">`
      + `<p class="muted">${countOf(songN, 'songs')} · ${countOf(albumN, 'albums')} · ${countOf(artistN, 'artists')}</p>`
      + (topChips.length ? `<div class="chips ideas-chips">${topChips.map((c) => c.kind === 'tag'
        ? `<button class="chip" type="button" data-ideatag="${esc(c.name)}">${esc(c.label)} (${c.count})</button>`
        : `<span class="chip">${esc(c.label)} (${c.count})</span>`).join('')}</div>` : '')
      + `</section>`;

    const aiSectionHtml = `<section class="section" id="ideas-ai" ${aiReady() ? '' : 'hidden'}>`
      + `<div class="card ai-review-card">`
      + `<div class="section-head"><h3>${icon('ai')} AI library review</h3><button class="btn ghost sm" type="button" id="ideas-tag-undo" ${aiTagUndoAvailable() ? '' : 'hidden'}>Undo last tags</button></div>`
      + `<p class="muted small">${esc(AI_REVIEW_DISCLOSURE_SHORT())}</p>`
      + `<div class="ai-actions"><button class="btn primary sm" type="button" id="ideas-ai-run">${icon('ai')} ${state.aiLibraryResult ? 'Review again' : 'Ask AI to review'}</button></div>`
      + `<div class="ai-loading" id="ideas-ai-load" role="status" hidden><span class="spin" aria-hidden="true"></span><span>Reviewing your library summary…</span><button class="btn ghost sm" type="button" id="ideas-ai-stop">Stop</button></div>`
      + `<div class="notice warn retry" id="ideas-ai-err" role="alert" hidden></div>`
      + `<div id="ideas-ai-res"></div>`
      + `</div></section>`;

    const nonAiSections = (groups.length
      ? `<section class="section"><div class="section-head"><h3>Collection ideas</h3></div><div class="ideas-cards">${groups.map(groupCard).join('')}</div></section>`
      : '')
      + (missingAlbums.length
        ? `<section class="section"><div class="section-head"><h3>Albums with missing songs</h3></div><div class="list">${missingAlbums.map(missingAlbumRow).join('')}</div></section>`
        : '')
      + (untaggedGroups.length
        ? `<section class="section"><div class="section-head"><h3>Songs without your tags</h3></div><div class="ideas-cards">${untaggedGroups.map(untaggedRow).join('')}</div></section>`
        : '');

    const nothingYet = !groups.length && !missingAlbums.length && !untaggedGroups.length
      ? emptyState('playlist', 'No ideas yet', 'Add or stream more music, or add a few personal tags to see collection ideas here.')
      : '';

    const bodyEl = $('#ideas-body', main);
    if (!bodyEl) { stopFocus(); return; }
    const place = again ? keepPlace(!!focusInfo) : null;
    bodyEl.innerHTML = summaryHtml + aiSectionHtml + (nonAiSections || nothingYet);

    const bindNotThis = (root) => {
      $$('[data-ideanotthis]', root).forEach((b) => {
        b.onclick = (ev) => busy(b, async () => {
          const key = b.dataset.ideanotthis || '';
          if (!key) return;
          const card = b.closest('[data-aicolcard], [data-aitagcard], [data-aimiss], [data-ideagroup], [data-untagged], .ideas-album-row');
          const attr = card && ['data-aicolcard', 'data-aitagcard', 'data-aimiss', 'data-ideagroup', 'data-untagged'].find((a) => card.hasAttribute(a));
          const kind = attr || (card && card.classList.contains('ideas-album-row') ? 'album' : 'any');
          const idx = attr ? Number(card.getAttribute(attr)) : (card ? $$('.ideas-album-row', main).indexOf(card) : 0);
          const had = document.activeElement === b;
          const gen = navGen;
          const act = watchAct(had, b);
          let redrew = false;
          try {
            const sig = b.dataset.ideasig || '';
            const allKeys = new Set([key]);
            if (sig && peerKeysBySig.has(sig)) {
              peerKeysBySig.get(sig).forEach((pk) => allKeys.add(pk));
            }
            for (const k of allKeys) {
              await apiCall('POST', '/ai/library-review/not-this', { key: k });
            }
            invalidateAiReviewCache();
            if (state.aiLibraryResult) {
              const lkSet = new Set([...allKeys].map((k) => k.toLowerCase()));
              state.aiLibraryResult = {
                ...state.aiLibraryResult,
                collections: (state.aiLibraryResult.collections || []).filter((c) => !lkSet.has(keyOf(c, 'ai_col', c.title))),
                tag_groups: (state.aiLibraryResult.tag_groups || []).filter((t) => !lkSet.has(keyOf(t, 'ai_tag', t.title))),
                missing_music: (state.aiLibraryResult.missing_music || []).filter((m) => !lkSet.has(keyOf(m, 'ai_missing', m.uri))),
              };
            }
            if (state.view === 'ideas' && gen === navGen) {
              redrew = true;
              await renderIdeasPage(main, apiCall, { focus: { had, act, gen, kind, idx } });
            }
          } finally {
            if (!redrew) act.stop();
          }
        }, ev);
      });
    };
    bindNotThis(bodyEl);

    $$('[data-ideatag]', bodyEl).forEach((b) => {
      b.onclick = () => setView('tag', b.dataset.ideatag);
    });
    $$('[data-openalbum]', bodyEl).forEach((b) => {
      const aid = b.dataset.openalbum;
      b.onclick = () => setView('item', { kind: 'album', id: aid.startsWith('lib-') ? aid : `lib-${aid}` });
    });

    const openColAction = (view, id) => (id && !(state.view === view && String(state.viewArg) === String(id)) ? { label: 'Open collection', run: () => setView(view, id) } : null);
    const saveSmartIdea = (b, title, rules, ev) => busy(b, async () => {
      if (!rules) return;
      const created = await apiCall('POST', '/smart', { ...rules, name: title });
      if (state.view === 'playlists') render();
      toast(
        `Saved “${(created && created.name) || title}”. It stays up to date.`,
        '',
        openColAction('smart', created && created.id),
      );
    }, ev);

    $$('[data-groupsmart]', bodyEl).forEach((b) => {
      b.onclick = (ev) => {
        const g = groups[Number(b.dataset.groupsmart)];
        return saveSmartIdea(b, g && g.title, g && g.suggested_rules, ev);
      };
    });

    $$('[data-groupsave]', bodyEl).forEach((b) => {
      b.onclick = (ev) => busy(b, async () => {
        const g = groups[Number(b.dataset.groupsave)];
        const uris = (g && g.tracks ? g.tracks : []).map((t) => t.uri).filter(Boolean);
        if (!uris.length) return;
        const res = await apiCall('POST', '/playlists/from-queue', { uris, name: g.title });
        if (res && res.playlist && res.playlist.summary) {
          const sum = res.playlist.summary;
          await collectionMade(sum);
          if (state.view === 'playlists') render();
          const skipped = Array.isArray(res.skipped) ? res.skipped.length : 0;
          toast(
            skipped ? `Saved “${sum.name}”; ${countOf(skipped, 'songs')} could not be added` : `Saved collection “${sum.name}”`,
            '',
            openColAction('playlist', sum.id),
          );
        }
      }, ev);
    });

    $$('[data-untaggedai]', bodyEl).forEach((b) => {
      b.onclick = async () => {
        const u = untaggedGroups[Number(b.dataset.untaggedai)];
        if (!u || !u.tracks) return;
        await openTagProposalsDialog(u.tracks, {
          title: u.title,
          scope: 'library-review',
          onApplied: () => {
            invalidateAiReviewCache();
            if (state.view === 'ideas') return renderIdeasPage(main, apiCall);
          },
          onUndo: (_res, u) => {
            invalidateAiReviewCache();
            if (state.view === 'ideas') return renderIdeasPage(main, apiCall, u && u.focusRetry ? { focusRetry: true, focusRetryGen: u.gen } : null);
          },
        });
      };
    });

    $$('[data-untaggedman]', bodyEl).forEach((b) => {
      b.onclick = async () => {
        const u = untaggedGroups[Number(b.dataset.untaggedman)];
        if (!u || !u.tracks) return;
        await openTagDialog(u.tracks, u.title, {
          onDone: (changed) => {
            if (changed) {
              invalidateAiReviewCache();
              if (state.view === 'ideas') return renderIdeasPage(main, apiCall);
            }
          },
        });
      };
    });

    const loadEl = $('#ideas-ai-load', main);
    const stopBtn = $('#ideas-ai-stop', main);
    const errEl = $('#ideas-ai-err', main);
    const resEl = $('#ideas-ai-res', main);
    const runBtn = $('#ideas-ai-run', main);
    const undoBtn = $('#ideas-tag-undo', main);
    let askCtrl = null;
    let inFlight = false;

    const syncUndo = () => {
      if (undoBtn) undoBtn.hidden = !aiTagUndoAvailable();
    };
    if (undoBtn) {
      undoBtn.onclick = (ev) => busy(undoBtn, async () => {
        await undoAiTagBatch();
        syncUndo();
        invalidateAiReviewCache();
      }, ev);
    }

    const paintAiResult = () => {
      if (!resEl) return;
      const ar = state.aiLibraryResult;
      if (!ar) {
        resEl.innerHTML = '';
        return;
      }
      const seenAiRuleSigs = new Set(groupRuleSigs);
      const cols = (Array.isArray(ar.collections) ? ar.collections : [])
        .filter((c) => {
          if (!Number(c.matched_count)) return false;
          const ck = keyOf(c, 'ai_col', c.title);
          if (dismissedSet.has(ck)) return false;
          const sig = ruleSignature(c.rules);
          if (sig) {
            addPeerKey(`rule:${sig}`, ck);
            if (seenAiRuleSigs.has(sig)) return false;
            seenAiRuleSigs.add(sig);
          }
          return true;
        });
      const seenAiSongSigs = new Set(untaggedSongSigs);
      const tagGroups = (Array.isArray(ar.tag_groups) ? ar.tag_groups : [])
        .filter((t) => {
          const tk = keyOf(t, 'ai_tag', t.title);
          if (dismissedSet.has(tk)) return false;
          const sig = songSetSignature(t.items);
          if (sig) {
            addPeerKey(`songs:${sig}`, tk);
            if (seenAiSongSigs.has(sig)) return false;
            seenAiSongSigs.add(sig);
          }
          return true;
        });
      const missing = (Array.isArray(ar.missing_music) ? ar.missing_music : [])
        .filter((m) => !dismissedSet.has(keyOf(m, 'ai_missing', m.uri)));

      resEl.innerHTML = `<p class="ai-reply">${esc(ar.reply || '')}</p>`
        + (cols.length
          ? `<div class="ideas-subsec"><h4>Smart collection ideas</h4><div class="ideas-cards">${cols.map((c, idx) => {
            const cKey = keyOf(c, 'ai_col', c.title);
            const cov = reviewTrackCover(c);
            const sig = ruleSignature(c.rules);
            const rulesLimit = c.rules && c.rules.limit ? c.rules.limit : 1000;
            const cappedNote = canSaveSmart && c.matched_count && c.matched_count > rulesLimit ? ` · Keeps up to ${fmtCount(rulesLimit)} songs` : '';
            return `<article class="card ideas-item-card" data-aicolcard="${idx}"><div class="ideas-item-head">${aiCoverHtml(c.title, cov)}<div class="grow"><div class="name">${esc(c.title)}</div>${canSaveSmart ? `<div class="sub">Stays up to date${esc(cappedNote)}</div>` : ''}</div>${c.matched_count ? `<span class="pill">${countOf(c.matched_count, 'songs')}</span>` : ''}</div><div class="ai-actions ideas-item-actions">${canSaveSmart ? `<button class="btn sm primary" type="button" data-aicol="${idx}">${icon('playlist')} Save collection</button>` : ''}<button class="btn sm ghost" type="button" data-ideanotthis="${esc(cKey)}"${sig ? ` data-ideasig="${esc(`rule:${sig}`)}"` : ''}>Not this</button></div></article>`;
          }).join('')}</div></div>`
          : '')
        + (tagGroups.length
          ? `<div class="ideas-subsec"><h4>Tag suggestions</h4><div class="ideas-cards">${tagGroups.map((tg, idx) => {
            const tgKey = tg.dismiss_key ? String(tg.dismiss_key).toLowerCase() : `ai_tag:${songSetSignature(tg.items)}`;
            const firstItem = Array.isArray(tg.items) ? tg.items[0] : null;
            const cov = reviewTrackCover(tg) || lookupItemCover(firstItem);
            const sig = songSetSignature(tg.items);
            const tagSummary = tagGroupSummary(tg);
            return `<article class="card ideas-item-card" data-aitagcard="${idx}"><div class="ideas-item-head">${aiCoverHtml(tg.title, cov)}<div class="grow"><div class="name">${esc(tg.title)}</div>${tagSummary ? `<div class="sub">${esc(tagSummary)}</div>` : ''}</div><span class="pill">${countOf((tg.items || []).length, 'songs')}</span></div><div class="ai-actions ideas-item-actions">${canTag() ? `<button class="btn sm primary" type="button" data-aitaggrp="${idx}">${icon('tag')} Review and publish tags</button>` : ''}<button class="btn sm ghost" type="button" data-ideanotthis="${esc(tgKey)}"${sig ? ` data-ideasig="${esc(`songs:${sig}`)}"` : ''}>Not this</button></div></article>`;
          }).join('')}</div></div>`
          : '')
        + (missing.length
          ? `<div class="ideas-subsec"><h4>Missing music near your albums</h4><div class="list">${missing.map((m, idx) => {
            const mKey = keyOf(m, 'ai_missing', m.uri);
            const svcLabel = m.service ? srcName(m.service) : '';
            const reasonHasSvc = svcLabel && m.reason && m.reason.toLowerCase().includes(svcLabel.toLowerCase());
            const metaLine = [m.artist, m.album, (!reasonHasSvc && svcLabel) ? svcLabel : ''].filter(Boolean).join(' · ');
            return `<div class="list-row ideas-missing-row" data-aimiss="${idx}">${aiCoverHtml(m.title, m.image)}<div class="grow"><div class="name">${esc(m.title)}</div><div class="sub">${esc(metaLine)}</div><div class="sub ai-pick-reason">${esc(m.reason)}</div></div><div class="ai-actions"><button class="btn sm" type="button" data-aimissplay="${idx}" aria-label="Play ${esc(m.title)}">${icon('play')} Play</button>${canSaveCol ? `<button class="btn sm" type="button" data-aimisssave="${idx}">Add to collection…</button>` : ''}<button class="btn sm ghost" type="button" data-ideanotthis="${esc(mKey)}">Not this</button></div></div>`;
          }).join('')}</div></div>`
          : '');

      bindNotThis(resEl);

      $$('[data-aicol]', resEl).forEach((b) => {
        b.onclick = (ev) => {
          const c = cols[Number(b.dataset.aicol)];
          return saveSmartIdea(b, c && c.title, c && c.rules, ev);
        };
      });

      $$('[data-aitaggrp]', resEl).forEach((b) => {
        b.onclick = async () => {
          const tg = tagGroups[Number(b.dataset.aitaggrp)];
          if (!tg || !tg.items) return;
          await openTagProposalsDialog(tg.items, {
            title: tg.title,
            scope: 'library-review',
            onApplied: () => {
              syncUndo();
              invalidateAiReviewCache();
            },
            onUndo: () => {
              syncUndo();
              invalidateAiReviewCache();
            },
          });
          syncUndo();
        };
      });

      $$('[data-aimissplay]', resEl).forEach((b) => {
        b.onclick = (ev) => busy(b, async () => {
          const m = missing[Number(b.dataset.aimissplay)];
          if (!m) return;
          await playSongs([{
            uri: m.stream_uri || m.uri,
            page: m.uri,
            track_id: m.track_id != null ? m.track_id : null,
            title: m.title,
            artist: m.artist,
            album: m.album || null,
            duration_ms: m.duration_ms || null,
            image: safeImg(m.image),
          }], 0);
        }, ev);
      });

      $$('[data-aimisssave]', resEl).forEach((b) => {
        b.onclick = async () => {
          const m = missing[Number(b.dataset.aimisssave)];
          if (!m) return;
          const addUri = m.uri || m.stream_uri;
          if (!addUri) return;
          await uriMenu(b, [addUri], m.title || 'New collection');
        };
      });
    };

    const setAiBusy = (on) => {
      if (!runBtn) return;
      if (on) {
        runBtn.setAttribute('aria-disabled', 'true');
        runBtn.setAttribute('aria-busy', 'true');
        runBtn.classList.add('is-busy');
      } else {
        runBtn.removeAttribute('aria-disabled');
        runBtn.removeAttribute('aria-busy');
        runBtn.classList.remove('is-busy');
      }
    };

    const runAiReview = async ({ fromRetry = false, fromRun = false } = {}) => {
      if (!aiReady() || inFlight) return;
      inFlight = true;
      const hadRun = fromRun || (!!runBtn && document.activeElement === runBtn);
      const hadRetry = fromRetry && !!errEl && errEl.contains(document.activeElement);
      const actRun = watchAct(hadRun || hadRetry, '#ideas-ai-run, #ideas-ai-retry, #ideas-ai-stop');
      if (errEl) errEl.hidden = true;
      if (loadEl) loadEl.hidden = false;
      if (!fromRun) setAiBusy(true);
      if (hadRetry) {
        const to = (stopBtn && !loadEl?.hidden ? stopBtn : runBtn);
        if (to) to.focus({ preventScroll: true });
      }
      askCtrl = new AbortController();
      try {
        const res = await apiCall('POST', '/ai/library-review/ask', {}, { signal: askCtrl.signal });
        inFlight = false;
        if (reqGen !== navGen || state.view !== 'ideas') return;
        state.aiLibraryResult = res;
        if (loadEl) loadEl.hidden = true;
        if (!fromRun) setAiBusy(false);
        if (runBtn) runBtn.innerHTML = `${icon('ai')} Review again`;
        paintAiResult();
        if ((hadRun || hadRetry) && !actRun.acted() && lostFocus() && runBtn) {
          runBtn.focus({ preventScroll: true });
        }
      } catch (er) {
        inFlight = false;
        if (reqGen !== navGen || state.view !== 'ideas' || (er && er.name === 'AbortError')) {
          if (!fromRun) setAiBusy(false);
          return;
        }
        if (loadEl) loadEl.hidden = true;
        if (!fromRun) setAiBusy(false);
        if (errEl) {
          errEl.hidden = false;
          errEl.innerHTML = `${esc((er && er.message) || 'Could not ask the AI server.')} <button class="btn sm ghost again" type="button" id="ideas-ai-retry">Try again</button>`;
          const rb = $('#ideas-ai-retry', errEl);
          if (rb) {
            rb.onclick = () => runAiReview({ fromRetry: true });
            if ((hadRun || hadRetry) && !actRun.acted() && lostFocus()) rb.focus({ preventScroll: true });
          }
        }
      } finally {
        actRun.stop();
        askCtrl = null;
      }
    };

    if (stopBtn) {
      stopBtn.onclick = () => {
        const hadStop = document.activeElement === stopBtn;
        if (askCtrl) {
          try { askCtrl.abort(); } catch { /* */ }
        }
        if (inFlight) {
          inFlight = false;
          apiCall('POST', '/ai/stop').catch(() => {});
        }
        if (loadEl) loadEl.hidden = true;
        setAiBusy(false);
        if (errEl) {
          errEl.hidden = false;
          errEl.innerHTML = 'Stopped. <button class="btn sm ghost again" type="button" id="ideas-ai-retry">Try again</button>';
          const rb = $('#ideas-ai-retry', errEl);
          if (rb) {
            rb.onclick = () => runAiReview({ fromRetry: true });
            if (hadStop) rb.focus({ preventScroll: true });
          }
        } else if (hadStop && runBtn) {
          runBtn.focus({ preventScroll: true });
        }
      };
    }

    if (runBtn) runBtn.onclick = () => {
      if (!aiReady() || inFlight) return;
      return runAiReview({ fromRun: true });
    };
    paintAiResult();

    state.drawnPage = 'ideas';
    if (place) place();
    if (focusInfo) {
      if (restoreOk()) {
        const pickFrom = (sel, i) => {
          const rows = $$(sel, main);
          const row = rows.length ? rows[Math.min(i, rows.length - 1)] : null;
          return row && ($('button:not([hidden]):not([disabled])', row) || row);
        };
        let to = null;
        if (focusInfo.kind === 'album') to = pickFrom('.ideas-album-row', focusInfo.idx || 0);
        else if (focusInfo.kind && focusInfo.kind.startsWith('data-')) to = pickFrom(`[${focusInfo.kind}]`, focusInfo.idx || 0);
        if (!to) {
          const aiKind = focusInfo.kind === 'data-aicolcard' || focusInfo.kind === 'data-aitagcard' || focusInfo.kind === 'data-aimiss';
          const sels = aiKind
            ? ['[data-aicolcard] button', '[data-aitagcard] button', '[data-aimiss] button', '#ideas-ai-run', '#ideas-tag-undo', '[data-ideatag]', '[data-ideagroup] button', '.ideas-album-row button', '[data-untagged] button']
            : ['[data-ideatag]', '[data-ideagroup] button', '.ideas-album-row button', '[data-untagged] button', '#ideas-ai-run', '[data-aicolcard] button', '[data-aitagcard] button', '[data-aimiss] button'];
          for (const sel of sels) {
            to = $$(sel, main).find((el) => !el.disabled && !el.closest('[hidden]'));
            if (to) break;
          }
        }
        if (to) to.focus({ preventScroll: true });
        else focusPage($('.page-head h2', main));
      }
      stopFocus();
    }

    if (state.aiLibraryAutoRun && aiReady()) {
      state.aiLibraryAutoRun = false;
      runAiReview();
    } else {
      state.aiLibraryAutoRun = false;
    }
  };
