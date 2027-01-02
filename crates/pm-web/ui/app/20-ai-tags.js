// AI assistant: "Tag these" checked proposal dialog and reversible batch Undo.
  const aiTagUndoAvailable = () => !!(state.aiTagUndo && Array.isArray(state.aiTagUndo.pairs) && state.aiTagUndo.pairs.length);

  const syncAiTagControls = () => {
    const show = aiReady() && canTag();
    const z = currentZone();
    const q = (isBrowser() ? state.browserQueue : (state.queueZone === state.zone ? state.queue : (z && z.queue) || [])) || [];
    const pt = $('#pltagai');
    const st = $('#smtagai');
    const ideasFallback = () => $$('#ideas-body button', main).find((b) => !b.closest('#ideas-ai') && !b.hidden && !b.disabled && b.getClientRects().length > 0 && !b.closest('[inert]'));
    hideControl($('#qtag'), !show || !q.length, ['#qtagundo', '#qask', '#qsave', '#qclear', '#qshuffle', '#qradio', '#qmenu']);
    hideControl($('#qtagundo'), !aiTagUndoAvailable(), ['#qtag', '#qask', '#qsave', '#qclear', '#qshuffle', '#qradio', '#qmenu']);
    hideControl($('#ideas-tag-undo'), !show || !aiTagUndoAvailable(), [...(show ? ['#ideas-ai-run'] : []), ideasFallback]);
    hideControl(pt, !show || (!!pt && pt.dataset.empty === '1'), ['#plplay', '#plshuffle', '#plzone', '#plshare', '#plmore']);
    hideControl(st, !show || (!!st && st.dataset.empty === '1'), ['#smplay', '#smshuffle', '#smedit']);
    hideControl($('#nptagai', overlay), !show, [() => npBesideField(), '#npmore', '#npclose'], overlay);
    if (typeof state.onNpMoreSync === 'function') state.onNpMoreSync();
  };

  const undoAiTagBatch = async (batch = state.aiTagUndo, opts = null) => {
    if (!batch || !Array.isArray(batch.pairs) || !batch.pairs.length || state.aiTagUndo !== batch || signedOut() || accountForgotten) return null;
    const fa = document.activeElement;
    const btn = fa && (fa.id === 'qtagundo' || fa.id === 'ideas-tag-undo') ? fa : null;
    const had = !!(btn || (opts && opts.fromToast && (lostFocus() || (fa && fa.closest && fa.closest('#toast')))));
    const gen = navGen;
    const act = watchAct(had, btn);
    const focusLive = (el) => {
      if (!el || !el.isConnected || el.disabled || el.hidden || !shown(el) || el.closest('[inert]')) return false;
      el.focus({ preventScroll: true });
      return document.activeElement === el;
    };
    const restoreAfterUndo = (allowMain = false) => {
      if (!had || act.acted() || gen !== navGen || !(lostFocus() || (allowMain && document.activeElement === main))) return;
      const np = $('#nowplaying');
      if (np && !np.hidden) {
        if (batch.openerInNp && typeof batch.restoreFocus === 'function' && batch.restoreFocus()) return;
        if (focusLive($('#npmore', np))) return;
        const sheet = $('#npbsheet', np);
        if (sheet && !sheet.hidden && !sheet.closest('[inert]')) {
          for (const sel of ['.np-stab.on', '#npgrab']) {
            if (focusLive($(sel, sheet))) return;
          }
        }
        focusLive($('#npclose', np));
        return;
      }
      if (!batch.openerInNp && typeof batch.restoreFocus === 'function' && batch.restoreFocus()) return;
      for (const sel of [...(aiTagUndoAvailable() ? ['#qtagundo', '#ideas-tag-undo'] : []), '#qtag', '#pltagai', '#smtagai', '#ideas-ai-run']) {
        if (focusLive($(sel))) return;
      }
      focusPage();
    };
    let ranUndo = false;
    try {
      const res = await api('POST', '/ai/tags/undo', { pairs: batch.pairs });
      if (state.aiTagUndo === batch) state.aiTagUndo = null;
      invalidateTagCaches();
      syncAiTagControls();
      // Restore before async onUndo so keepPlace() captures the target, and again after in case
      // onUndo replaces #main synchronously (e.g. Library ideas or Smart collection loading()).
      restoreAfterUndo();
      const focusRetry = had && !act.acted() && gen === navGen;
      state.undoFocusRetry = focusRetry ? gen : null;
      try {
        if (typeof batch.onUndo === 'function') {
          ranUndo = true;
          await batch.onUndo(res, { focusRetry, gen });
        }
      } finally {
        if (state.undoFocusRetry === gen) state.undoFocusRetry = null;
      }
      while (lastDrawing && lastDrawing.on && gen === navGen) await lastDrawing.done.catch(() => {});
      restoreAfterUndo(ranUndo);
      toast(`Removed ${countOf(res.removed, 'tags')}`);
      return res;
    } finally {
      act.stop();
      restoreAfterUndo(ranUndo);
    }
  };

  const normalizeTagTargets = (rawItems, coverMap = null) => {
    const list = Array.isArray(rawItems) ? rawItems : (rawItems ? [rawItems] : []);
    const out = [];
    for (const it of list) {
      if (!it || (it.card && !it.canTag)) continue;
      const target = typeof trackTagTarget === 'function' ? trackTagTarget(it) : null;
      const tid = target && target.track_id != null
        ? Number(target.track_id)
        : it.track_id != null
          ? Number(it.track_id)
          : trackIdOf(it);
      const rawFallback = it.page || it.rawUri || it.canonical_uri || it.uri || null;
      const fallbackStr = rawFallback && !/^track:\d+$/.test(String(rawFallback)) ? String(rawFallback) : null;
      const uri = (target && target.uri) || fallbackStr;
      if (!uri && tid == null) continue;
      const cached = tid != null && state.trackCache ? state.trackCache.get(`track:${tid}`) : null;
      const rawAlbId = (it.album && it.album.id != null ? it.album.id : null)
        ?? (it.album_id != null ? String(it.album_id).replace(/^lib-/, '') : null)
        ?? (cached && cached.album && cached.album.id != null ? cached.album.id : null);
      const albCover = rawAlbId != null && /^\d+$/.test(String(rawAlbId)) ? `/v1/library/albums/${rawAlbId}/cover` : null;
      const img = safeImg(it.image || (it.album && it.album.image) || (cached && cached.image) || albCover);
      if (coverMap && img) {
        if (uri) coverMap.set(`u:${String(uri).toLowerCase()}`, img);
        if (tid != null) coverMap.set(`id:${tid}`, img);
      }
      out.push({
        uri: uri ? String(uri) : null,
        track_id: tid,
        title: itemName(it) || it.title || '',
        artist: it.artist || '',
        album: typeof it.album === 'string' ? it.album : (it.album && it.album.title) || null,
        year: it.year != null ? Number(it.year) : null,
      });
    }
    return out;
  };

  // Opens a modal proposing tags for `rawItems`. Nothing is sent to `/v1/ai/tags/apply` until the
  // person approves checked tags with Publish. Resolves true when at least one tag was published.
  const openTagProposalsDialog = (rawItems, opts = {}) => new Promise((resolve) => {
    if (!aiReady() || !canTag()) {
      toast('Turn on the AI assistant in Settings to propose tags.');
      resolve(false);
      return;
    }
    const coverByItem = new Map();
    const allTargets = normalizeTagTargets(rawItems, coverByItem);
    if (!allTargets.length) {
      toast('Nothing to tag here yet.');
      resolve(false);
      return;
    }
    const truncated = allTargets.length > 50;
    const items = allTargets.slice(0, 50);
    const title = opts.title || 'Songs';
    const d = document.createElement('dialog');
    d.className = 'dialog ai-dialog aitag-dialog';
    d.innerHTML = `<div class="ai-head"><h2>Tag these</h2><button class="icon-btn" type="button" data-close aria-label="Close">${icon('close')}</button></div>`
      + `<p class="muted small ai-zone-note">${esc(title)} · ${countOf(items.length, 'songs')}${truncated ? ' (first 50)' : ''} · ${esc(AI_TAG_DISCLOSURE_SHORT())}</p>`
      + `<div class="ai-loading" id="aitagload" role="status"><span class="spin" aria-hidden="true"></span><span>Looking at songs and your tag style…</span><button class="btn ghost sm" type="button" id="aitagstop">Stop</button></div>`
      + `<div class="notice warn" id="aitagerr" role="alert" hidden></div>`
      + `<div id="aitagres" hidden></div>`
      + `<p class="muted small aitag-pubnote">Published tags are public on your account.</p>`
      + `<div class="dialog-actions" id="aitagfoot"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn primary" type="button" id="aitagpub" disabled>Publish</button></div>`;
    document.body.appendChild(d);

    let askCtrl = null;
    let inFlight = false;
    let settled = false;
    let stateData = null;
    let checked = [];

    const rawOpener = typeof opts.opener === 'function'
      ? null
      : (opts.opener && opts.opener.isConnected ? opts.opener : (document.activeElement && document.activeElement !== document.body ? document.activeElement : null));
    const openerId = rawOpener && rawOpener.id ? rawOpener.id : null;
    const openerInNp = opts.scope === 'now-playing' || !!(rawOpener && rawOpener.closest && rawOpener.closest('#nowplaying'));
    const resolveOpener = () => {
      if (typeof opts.opener === 'function') return opts.opener();
      if (rawOpener && rawOpener.isConnected) return rawOpener;
      if (!openerId) return null;
      const scope = openerInNp ? $('#nowplaying') : $('#main');
      return scope && (!openerInNp || !scope.hidden) ? $(`#${CSS.escape(openerId)}`, scope) : null;
    };
    const restoreOpener = () => {
      const target = resolveOpener();
      if (target && target.isConnected && !target.disabled && !target.hidden && shown(target) && !target.closest('[inert]')) {
        target.focus({ preventScroll: true });
        return document.activeElement === target;
      }
      return false;
    };

    const tr = { open: () => d.open, close: (fromBack) => done(fromBack, false) };
    const done = (fromBack, ok = false) => {
      if (settled) return;
      settled = true;
      const hadFocus = d.contains(document.activeElement);
      if (askCtrl) {
        try { askCtrl.abort(); } catch { /* */ }
      }
      if (inFlight) {
        inFlight = false;
        api('POST', '/ai/stop').catch(() => {});
      }
      const k = transients.indexOf(tr);
      if (k >= 0) transients.splice(k, 1);
      if (d.open) {
        if (d.close) d.close();
        else d.removeAttribute('open');
      }
      d.remove();
      if (fromBack !== true) popTransient();
      if (!ok && (hadFocus || lostFocus())) restoreOpener();
      resolve(!!ok);
    };
    transients.push(tr);
    pushTransient();

    const loadEl = $('#aitagload', d);
    const errEl = $('#aitagerr', d);
    const resEl = $('#aitagres', d);
    const pubBtn = $('#aitagpub', d);
    const stopBtn = $('#aitagstop', d);
    // Only move focus when the user is still on the loading wait (heading, Stop, dialog, or lost),
    // never stealing focus if they already tabbed onto Cancel or Close.
    const shouldMoveFocus = () => {
      const fa = document.activeElement;
      const h = $('h2', d);
      return !fa || fa === document.body || fa === d || fa === h || fa === stopBtn || !d.contains(fa);
    };

    const selectedPairs = () => {
      if (!stateData || !Array.isArray(stateData.items)) return [];
      const pairs = [];
      stateData.items.forEach((it, gi) => {
        const set = checked[gi];
        if (!set) return;
        it.proposed.forEach((p, pi) => {
          if (set.has(pi)) {
            pairs.push({
              uri: it.uri || null,
              track_id: it.track_id != null ? it.track_id : null,
              label: p.label,
            });
          }
        });
      });
      return pairs;
    };

    const syncPublishBtn = () => {
      const n = selectedPairs().length;
      pubBtn.disabled = n === 0;
      pubBtn.textContent = n > 0 ? `Publish (${n})` : 'Publish';
      const cntEl = $('#aitagcount', resEl);
      if (cntEl) cntEl.textContent = `${countOf(n, 'tags')} selected`;
    };

    const paintLoaded = () => {
      if (!stateData) return;
      resEl.hidden = false;
      const groups = stateData.items || [];
      if (!groups.length) {
        resEl.innerHTML = `<p class="ai-reply">${esc(stateData.reply || 'No new tags to propose for these songs.')}</p>`;
        syncPublishBtn();
        return;
      }
      const coverOf = (it) => (it.uri && coverByItem.get(`u:${String(it.uri).toLowerCase()}`))
        || (it.track_id != null && coverByItem.get(`id:${Number(it.track_id)}`))
        || null;
      const replyRaw = (stateData.reply || '').trim();
      const showReply = !!replyRaw && !/^Proposed tags\b/i.test(replyRaw);
      resEl.innerHTML = (showReply ? `<p class="ai-reply">${esc(replyRaw)}</p>` : '')
        + `<div class="ai-tag-toolbar"><span class="muted small" id="aitagcount"></span><span class="ai-tag-picks"><button class="btn ghost sm" type="button" id="aitagall">Select all</button><button class="btn ghost sm" type="button" id="aitagnone">Clear</button></span></div>`
        + `<div class="ai-tag-groups">${groups.map((it, gi) => {
          const set = checked[gi] || new Set();
          return `<div class="ai-tag-group">`
            + `<div class="ai-tag-head">${aiCoverHtml(it.title, coverOf(it))}<div class="grow"><div class="name">${esc(it.title)}</div><div class="sub">${esc(it.artist || '')}</div></div></div>`
            + (it.existing_tags && it.existing_tags.length ? `<div class="muted small ai-tag-existing">Already tagged: ${it.existing_tags.map((t) => `#${esc(t)}`).join(', ')}</div>` : '')
            + `<div class="ai-tag-list">${it.proposed.map((p, pi) => `<label class="ai-tag-row"><input type="checkbox" class="ai-tag-chk" data-gi="${gi}" data-pi="${pi}" ${set.has(pi) ? 'checked' : ''}><span class="aitag-chip">#${esc(p.label)}</span><span class="muted small aitag-why">${esc(p.reason)}</span></label>`).join('')}</div>`
            + `</div>`;
        }).join('')}</div>`;

      $$('.ai-tag-chk', resEl).forEach((cb) => {
        cb.onchange = () => {
          const gi = Number(cb.dataset.gi);
          const pi = Number(cb.dataset.pi);
          if (!checked[gi]) checked[gi] = new Set();
          if (cb.checked) checked[gi].add(pi);
          else checked[gi].delete(pi);
          syncPublishBtn();
        };
      });
      const allB = $('#aitagall', resEl);
      if (allB) allB.onclick = () => {
        groups.forEach((it, gi) => { checked[gi] = new Set(it.proposed.map((_, pi) => pi)); });
        $$('.ai-tag-chk', resEl).forEach((cb) => { cb.checked = true; });
        syncPublishBtn();
      };
      const noneB = $('#aitagnone', resEl);
      if (noneB) noneB.onclick = () => {
        groups.forEach((_, gi) => { checked[gi] = new Set(); });
        $$('.ai-tag-chk', resEl).forEach((cb) => { cb.checked = false; });
        syncPublishBtn();
      };
      syncPublishBtn();
    };

    const runFetch = async () => {
      errEl.hidden = true;
      resEl.hidden = true;
      loadEl.hidden = false;
      pubBtn.disabled = true;
      inFlight = true;
      askCtrl = new AbortController();
      try {
        const res = await api('POST', '/ai/tag-proposals', {
          scope: opts.scope || null,
          items,
        }, { signal: askCtrl.signal });
        inFlight = false;
        if (!d.isConnected || settled) return;
        stateData = res;
        checked = (res.items || []).map((it) => new Set(
          (it.proposed || []).map((p, pi) => (p.grounded ? pi : -1)).filter((pi) => pi >= 0),
        ));
        loadEl.hidden = true;
        paintLoaded();
        if (shouldMoveFocus()) {
          const firstChk = $('.ai-tag-chk', resEl);
          if (firstChk) firstChk.focus({ preventScroll: true });
          else { const closeBtn = $('#aitagfoot [data-close]', d); if (closeBtn) closeBtn.focus({ preventScroll: true }); }
        }
      } catch (er) {
        inFlight = false;
        if (!d.isConnected || settled || (er && er.name === 'AbortError')) return;
        const moveFocus = shouldMoveFocus();
        loadEl.hidden = true;
        errEl.hidden = false;
        errEl.innerHTML = `${esc((er && er.message) || 'Could not ask the AI server.')} <button class="btn sm ghost again" type="button" id="aitagretry">Try again</button>`;
        errEl.scrollIntoView({ block: 'nearest' });
        const rb = $('#aitagretry', errEl);
        if (rb) {
          rb.onclick = () => {
            runFetch();
            stopBtn.focus({ preventScroll: true });
          };
          if (moveFocus) rb.focus({ preventScroll: true });
        }
      } finally {
        askCtrl = null;
      }
    };

    stopBtn.onclick = () => {
      if (askCtrl) {
        try { askCtrl.abort(); } catch { /* */ }
      }
      if (inFlight) {
        inFlight = false;
        api('POST', '/ai/stop').catch(() => {});
      }
      loadEl.hidden = true;
      errEl.hidden = false;
      errEl.innerHTML = 'Stopped. <button class="btn sm ghost again" type="button" id="aitagretry">Try again</button>';
      const rb = $('#aitagretry', errEl);
      if (rb) {
        rb.onclick = () => {
          runFetch();
          stopBtn.focus({ preventScroll: true });
        };
        rb.focus({ preventScroll: true });
      }
    };

    pubBtn.onclick = (ev) => busy(pubBtn, async () => {
      errEl.hidden = true;
      const pairs = selectedPairs();
      if (!pairs.length) return;
      try {
        const res = await api('POST', '/ai/tags/apply', { pairs });
        invalidateTagCaches();
        const added = Array.isArray(res && res.added) ? res.added : [];
        const skipped = Number((res && res.skipped_existing) || 0);
        if (!added.length) {
          toast(skipped ? 'Those tags were already on these songs.' : 'No tags were added.');
          done(undefined, false);
          return;
        }
        const onRefresh = opts.onUndo || opts.onApplied || (() => {
          if (['item', 'playlist', 'smart', 'tags', 'tag'].includes(state.view)) return render();
          return undefined;
        });
        const batch = {
          pairs: added,
          scope: opts.scope || 'songs',
          title,
          onUndo: onRefresh,
          openerInNp,
          restoreFocus: restoreOpener,
        };
        state.aiTagUndo = batch;
        syncAiTagControls();
        if (typeof opts.onApplied === 'function') opts.onApplied(res);
        const msg = skipped
          ? `Published ${countOf(added.length, 'tags')} (${skipped} already present)`
          : `Published ${countOf(added.length, 'tags')}`;
        done(undefined, true);
        const ub = toast(msg, '', { label: 'Undo', run: () => undoAiTagBatch(batch, { fromToast: true }) });
        focusUndo(ub);
        if (lostFocus()) restoreOpener();
      } catch (er) {
        if (!settled && d.isConnected && d.open) {
          errEl.hidden = false;
          errEl.textContent = (er && er.message) || 'Could not publish tags.';
          errEl.scrollIntoView({ block: 'nearest' });
          return;
        }
        throw er;
      }
    }, ev);

    $$('[data-close]', d).forEach((b) => { b.onclick = () => done(undefined, false); });
    d.addEventListener('cancel', (ev) => { ev.preventDefault(); done(undefined, false); });
    showFieldDialog(d, stopBtn, {});
    runFetch();
  });

  state.onAiControlsSync = syncAiTagControls;
