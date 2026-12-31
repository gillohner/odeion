// AI assistant: Settings > AI, Ask queue builder, follow-up steering, per-zone Undo, and saving as collection or smart rules.
  const AI_REACHES = [
    ['me', 'Just me'],
    ['following', 'Following'],
    ['friends', 'Friends'],
    ['wot', 'My network'],
    ['all', 'Everyone'],
  ];
  const aiReady = () => offers('ai') && !signedOut() && !isOffline() && !!(state.aiStatus && state.aiStatus.enabled && state.aiStatus.configured);
  const aiUndoMap = () => (state.aiUndoByZone || (state.aiUndoByZone = new Map()));
  const aiSessionMap = () => (state.aiSessionsByZone || (state.aiSessionsByZone = new Map()));
  const aiUndoAvailable = (zid = state.zone) => aiUndoMap().has(zid);

  const hideControl = (el, shouldHide, fallbacks, scope = main) => {
    if (!el) return;
    const active = document.activeElement;
    const had = shouldHide && !!active && (active === el || el.contains(active)) && !el.closest('[inert]');
    el.hidden = shouldHide;
    if (!had) return;
    for (const target of fallbacks) {
      const to = typeof target === 'function' ? target() : $(target, scope);
      if (to && !to.hidden && !to.disabled && to.getClientRects().length > 0 && !to.closest('[inert]')) {
        to.focus({ preventScroll: true });
        if (document.activeElement === to) return;
      }
    }
    if (scope !== overlay && typeof focusPage === 'function') focusPage();
  };

  const syncAiControls = () => {
    const show = aiReady();
    hideControl($('#askopen'), !show, ['#search', '#me'], document);
    hideControl($('#h-ask'), !show, ['#hedit']);
    hideControl($('#qask'), !show, ['#qundo', ...(show ? ['#qtag'] : []), '#qtagundo', '#qsave', '#qclear', '#qshuffle', '#qradio', '#qmenu']);
    hideControl($('#qundo'), !aiUndoAvailable(state.zone), ['#qask', '#qtag', '#qtagundo', '#qsave', '#qclear', '#qshuffle', '#qradio', '#qmenu']);
    $$('[data-untaggedai]').forEach((b) => {
      hideControl(b, !show, ['[data-untaggedman]', '[data-ideanotthis]'], b.closest('.ideas-item-card') || main);
    });
    const hRev = $('#h-aireview');
    if (hRev && typeof mountAiReviewBanner === 'function') {
      const hadInRev = !!(document.activeElement && hRev.contains(document.activeElement) && !hRev.closest('[inert]'));
      mountAiReviewBanner(hRev);
      if (hadInRev && (hRev.hidden || !hRev.contains(document.activeElement)) && lostFocus()) {
        const to = ['#h-ask', '#hedit'].map((s) => $(s, main)).find((el) => el && !el.hidden && !el.disabled && el.getClientRects().length > 0 && !el.closest('[inert]'));
        if (to) to.focus({ preventScroll: true });
        else if (typeof focusPage === 'function') focusPage();
      }
    }
    if (typeof state.onAiControlsSync === 'function') state.onAiControlsSync();
    const ideasFallback = () => $$('#ideas-body button', main).find((b) => !b.closest('#ideas-ai') && !b.hidden && !b.disabled && b.getClientRects().length > 0 && !b.closest('[inert]'));
    hideControl($('#ideas-ai'), !show, [ideasFallback]);
  };

  const loadAiStatus = async () => {
    if (!offers('ai') || isOffline() || signedOut()) {
      state.aiStatus = null;
      syncAiControls();
      return null;
    }
    try {
      const st = await api('GET', '/ai/status');
      state.aiStatus = st;
      syncAiControls();
      return st;
    } catch {
      state.aiStatus = null;
      syncAiControls();
      return null;
    }
  };

  const renderAiSettingsCard = ({ phone = false } = {}) => {
    if (!offers('ai') || (!phone && !isOwner())) return '';
    return `<div class="set-group" id="set-ai"><h3 class="set-h">AI assistant</h3><div class="set-rows"><div id="aibox"><div class="skeleton" style="height:120px"></div></div></div></div>`;
  };

  const mountAiSettingsCard = async (root, { phone = false } = {}) => {
    const box = $('#aibox', root);
    if (!box) return;
    const normalizeUrlClient = (p, u) => {
      const t = String(u || '').trim().replace(/\/+$/, '');
      if (t) return t;
      if (p === 'openai') return 'https://api.openai.com/v1';
      if (p === 'anthropic') return 'https://api.anthropic.com/v1';
      return '';
    };
    const isAnthropic = (p) => p === 'anthropic';
    const paint = (st, errMsg = '') => {
      if (!box.isConnected) return;
      if (errMsg) {
        box.innerHTML = `<div class="notice warn retry" role="alert">${esc(errMsg)} <button class="btn sm" type="button" id="aireload">Try again</button></div>`;
        const rb = $('#aireload', box);
        if (rb) rb.onclick = (ev) => busy(rb, () => load(), ev);
        return;
      }
      const cfg = st || { enabled: false, provider: 'openai_compatible', base_url: '', model: '', has_key: false };
      const note = phone ? 'Stays on this phone.' : 'Only the node admin sees or changes this.';
      const statusPill = cfg.enabled ? `<span class="pill ok">On${cfg.model ? ` · ${esc(cfg.model)}` : ''}</span>` : '<span class="pill">Off</span>';
      box.innerHTML = `<div class="set-row"><div class="set-label"><div class="set-name">Use AI assistant</div><p class="set-help">Ask for a queue, follow-ups, or tags. ${esc(note)}</p></div><div class="set-ctl">${statusPill} <input type="checkbox" class="switch" role="switch" id="aiswitch" ${cfg.enabled ? 'checked' : ''} aria-label="Use AI assistant"></div></div>`
        + `<form class="set-row set-block" id="aiform"><div class="set-body"><div class="stack">`
        + `<label class="field"><span>Format</span><select class="input" id="aiprovider" aria-label="AI format"><option value="openai_compatible" ${cfg.provider === 'openai_compatible' ? 'selected' : ''}>OpenAI-compatible (Ollama, OpenRouter…)</option><option value="openai" ${cfg.provider === 'openai' ? 'selected' : ''}>OpenAI</option><option value="anthropic" ${cfg.provider === 'anthropic' ? 'selected' : ''}>Anthropic</option></select></label>`
        + `<label class="field"><span>Server address</span><input class="input" id="aiurl" value="${esc(cfg.base_url || '')}" placeholder="http://127.0.0.1:11434/v1" autocomplete="off" spellcheck="false" aria-label="AI server address"></label>`
        + `<label class="field"><span>Model</span><input class="input" id="aimodel" value="${esc(cfg.model || '')}" placeholder="gpt-4o-mini or llama3.2" autocomplete="off" spellcheck="false" aria-label="AI model"></label>`
        + `<label class="field"><span>API key</span><input class="input" id="aikey" type="password" autocomplete="new-password" placeholder="${cfg.has_key ? 'Key saved (enter to replace)' : cfg.provider === 'openai_compatible' ? 'Optional for local Ollama' : 'API key'}" aria-label="AI API key"></label>`
        + `<p class="muted small" id="aikeynote" hidden></p>`
        + `<p class="muted small">${esc(cfg.disclosure || 'Sends your request, current queue, library summary, and matching song details (titles, artists, albums, years, lengths, and tags) to this AI server; never sends listening history, Pubky names, or Pubky keys.')}</p>`
        + `<div class="actions"><button class="btn primary" id="aisave" type="submit">Save</button><button class="btn" id="aitest" type="button">Test</button>${cfg.has_key ? '<button class="btn ghost sm" id="aiclear" type="button">Remove key</button>' : ''}</div>`
        + `<p class="small" id="aitestout" role="status" hidden></p>`
        + `</div></div></form>`;

      const sw = $('#aiswitch', box);
      const provEl = $('#aiprovider', box);
      const urlEl = $('#aiurl', box);
      const modelEl = $('#aimodel', box);
      const keyEl = $('#aikey', box);
      const keyNote = $('#aikeynote', box);
      const testOut = $('#aitestout', box);
      const savedUrl = normalizeUrlClient(cfg.provider, cfg.base_url);
      const savedAnthropic = isAnthropic(cfg.provider);

      const syncAddrChange = () => {
        const p = provEl.value;
        const nextUrl = normalizeUrlClient(p, urlEl.value);
        const changed = !!cfg.has_key && ((!!savedUrl && nextUrl !== savedUrl) || isAnthropic(p) !== savedAnthropic);
        if (keyNote) {
          keyNote.hidden = !changed;
          if (changed) keyNote.textContent = 'Address changed — enter the API key again.';
        }
        keyEl.placeholder = cfg.has_key && !changed ? 'Key saved (enter to replace)' : (p === 'openai_compatible' ? 'Optional for local Ollama' : 'API key');
        return changed;
      };

      provEl.onchange = () => {
        const p = provEl.value;
        if (!urlEl.value.trim() || urlEl.value === 'https://api.openai.com/v1' || urlEl.value === 'https://api.anthropic.com/v1') {
          urlEl.value = p === 'openai' ? 'https://api.openai.com/v1' : p === 'anthropic' ? 'https://api.anthropic.com/v1' : '';
        }
        syncAddrChange();
      };
      urlEl.oninput = syncAddrChange;

      const saveWith = async (enabledOverride = null, clearKey = false) => {
        const activeId = box.contains(document.activeElement) ? document.activeElement.id : null;
        const p = provEl.value;
        const body = {
          enabled: enabledOverride !== null ? enabledOverride : sw.checked,
          provider: p,
          base_url: urlEl.value.trim(),
          model: modelEl.value.trim(),
          ...(clearKey ? { clear_key: true } : keyEl.value.trim() ? { api_key: keyEl.value.trim() } : {}),
        };
        const updated = await api('PUT', '/ai/settings', body);
        await loadAiStatus();
        paint(updated);
        if (activeId) {
          const target = $(`#${activeId}`, box) || $('#aisave', box);
          if (target) target.focus({ preventScroll: true });
        }
        return updated;
      };

      sw.onchange = async () => {
        sw.disabled = true;
        try {
          const updated = await saveWith(sw.checked, false);
          toast(updated.enabled ? 'AI assistant is on' : 'AI assistant is off');
        } catch (e) {
          sw.checked = !sw.checked;
          toast(e.message, 'error');
        } finally {
          if (sw.isConnected) sw.disabled = false;
        }
      };

      $('#aiform', box).onsubmit = (e) => {
        e.preventDefault();
        return busy($('#aisave', box), async () => {
          try {
            await saveWith(null, false);
            toast('AI settings saved');
          } catch (er) {
            toast(er.message, 'error');
          }
        }, e);
      };

      const testBtn = $('#aitest', box);
      testBtn.onclick = (ev) => busy(testBtn, async () => {
        testOut.hidden = false;
        testOut.className = 'small muted';
        testOut.textContent = 'Testing connection…';
        try {
          const p = provEl.value;
          const r = await api('POST', '/ai/test', {
            provider: p,
            base_url: urlEl.value.trim(),
            model: modelEl.value.trim(),
            ...(keyEl.value.trim() ? { api_key: keyEl.value.trim() } : {}),
          });
          testOut.className = `small ${r.ok ? 'ok-text' : 'warn-text'}`;
          testOut.textContent = r.message + (r.ok && r.latency_ms ? ` (${r.latency_ms} ms)` : '');
        } catch (er) {
          testOut.className = 'small warn-text';
          testOut.textContent = er.message;
        }
      }, ev);

      const clr = $('#aiclear', box);
      if (clr) clr.onclick = (ev) => busy(clr, async () => {
        try {
          await saveWith(false, true);
          toast('AI key removed');
        } catch (er) {
          toast(er.message, 'error');
        }
      }, ev);
    };

    const load = async () => {
      try {
        const st = await api('GET', '/ai/settings');
        paint(st);
      } catch (e) {
        paint(null, e.message);
      }
    };
    await load();
  };

  const snapshotZoneQueue = async (zid) => {
    if (zid === BROWSER) {
      let index = state.browserIndex;
      let position_sec = browserTime();
      let paused = audio.paused && !state.ytOn;
      if (index < 0 && state.restoredAt) {
        const at = savedBrowserAt();
        if (at) {
          index = at.index;
          position_sec = state.restoredAt.pos || at.pos || 0;
          paused = true;
        }
      }
      return {
        zone: BROWSER,
        queue: state.browserQueue.map((it) => ({ ...it })),
        index,
        position_sec,
        paused,
        shuffle: browserShuffle(),
        repeat: browserRepeat(),
      };
    }
    const [zs, q] = await Promise.all([
      api('GET', `/zones/${encodeURIComponent(zid)}`),
      api('GET', `/zones/${encodeURIComponent(zid)}/queue`),
    ]);
    return {
      zone: zid,
      queue: Array.isArray(q) ? q : [],
      index: zs && zs.queue_index != null ? zs.queue_index : null,
      position_ms: (zs && zs.now_playing && zs.now_playing.position_ms) || 0,
      transport: (zs && zs.transport) || 'stopped',
      shuffle: !!(zs && zs.shuffle),
      repeat: (zs && zs.repeat) || 'off',
      radio: !!(zs && zs.radio),
    };
  };

  const restoreZoneSnapshot = async (snap) => {
    if (!snap) return false;
    const zid = snap.zone;
    if (zid === BROWSER) {
      clearPreload();
      setBrowserShuffle(!!snap.shuffle);
      try { localStorage.setItem('pm.repeat', snap.repeat || 'off'); } catch { /* no storage */ }
      state.browserQueue = (snap.queue || []).map((it) => ({ ...it }));
      if (!state.browserQueue.length) {
        audio.pause();
        if (audioEl.getAttribute('src')) { audioEl.removeAttribute('src'); audioEl.load(); }
        state.browserIndex = -1;
        state.restoredAt = null;
        saveBrowserQueue();
        renderBar();
        renderModes();
      } else {
        const idx = snap.index >= 0 && snap.index < state.browserQueue.length ? snap.index : 0;
        const it = state.browserQueue[idx];
        const pos = Math.max(0, Number(snap.position_sec) || 0);
        if (snap.paused) {
          audio.pause();
          state.browserIndex = idx;
          if (typeof ytOf === 'function' && ytOf(it.uri)) {
            browserPlay(idx, pos, false);
          } else {
            holdPlace(it, pos);
            audio.preload = 'metadata';
            browserSrc(it);
          }
          saveBrowserQueue();
          renderBar();
        } else {
          browserPlay(idx, pos, true);
        }
        renderModes();
      }
      if (typeof markBrowserQueue === 'function') markBrowserQueue();
      if (state.view === 'queue') render();
      return true;
    }
    if (!needZone(zid)) return false;
    await zoneOp(zid, async (t) => {
      const ev0 = evOf(zid);
      if (!snap.queue || !snap.queue.length) {
        await api('DELETE', `/zones/${encodeURIComponent(zid)}/queue`, undefined, { signal: t.signal });
        await api('PUT', `/zones/${encodeURIComponent(zid)}/repeat`, { repeat: snap.repeat || 'off' }, { signal: t.signal }).catch(() => {});
        await api('PUT', `/zones/${encodeURIComponent(zid)}/shuffle`, { shuffle: !!snap.shuffle }, { signal: t.signal }).catch(() => {});
        await api('PUT', `/zones/${encodeURIComponent(zid)}/radio`, { on: !!snap.radio }, { signal: t.signal }).catch(() => {});
      } else {
        const st = await api('POST', `/zones/${encodeURIComponent(zid)}/load`, {
          items: snap.queue,
          index: snap.index,
          position_ms: snap.position_ms || 0,
          transport: snap.transport || 'stopped',
          shuffle: !!snap.shuffle,
          repeat: snap.repeat || 'off',
          radio: !!snap.radio,
        }, { signal: t.signal });
        applyAnswer(st, ev0);
      }
    });
    refreshQueue();
    if (state.view === 'queue') render();
    return true;
  };

  let askDialogOpen = null;
  const askDialogVisible = () => !!(askDialogOpen && askDialogOpen.isConnected && askDialogOpen.open);

  const undoAiQueue = async (zid = state.zone, quiet = false) => {
    const snap = aiUndoMap().get(zid);
    if (!snap) return false;
    await restoreZoneSnapshot(snap);
    aiUndoMap().delete(zid);
    const sess = aiSessionMap().get(zid);
    if (sess) {
      sess.applied = false;
      sess.appliedHow = null;
      sess.queueNote = '';
      sess.savedLink = null;
    }
    syncAiControls();
    if (!quiet && !askDialogVisible()) toast('Restored the previous queue');
    return true;
  };

  const picksToQueueItems = (picks) => (picks || []).map((p, k) => ({
    id: p.track_id != null ? p.track_id : undefined,
    uri: p.track_id != null ? `track:${p.track_id}` : (p.stream_uri || p.uri),
    track_id: p.track_id != null ? p.track_id : null,
    title: p.title || 'Untitled',
    artist: p.artist || '',
    album: p.album || '',
    duration_ms: p.duration_ms || null,
    image: p.image || null,
    reason: p.reason || null,
    ord: k,
  }));

  const applyAiPicks = async (zid, picks, how = 'replace', { rethrow = false } = {}) => {
    const items = picksToQueueItems(picks);
    if (!items.length) return false;
    if (zid !== BROWSER && !needZone(zid, { play: how === 'replace' })) return false;
    const snap = await snapshotZoneQueue(zid);

    if (zid === BROWSER) {
      if (how === 'replace') {
        browserLoad(items, false);
      } else {
        const wasEmpty = !state.browserQueue.length;
        browserAppend(items);
        if (wasEmpty) browserPlay(0, 0, true);
      }
      aiUndoMap().set(zid, snap);
      syncAiControls();
      if (state.view === 'queue') render();
      const note = how === 'replace' ? `Queued ${countOf(items.length, 'songs')}` : `Added ${countOf(items.length, 'songs')} to end of queue`;
      if (!askDialogVisible()) {
        toast(note, '', {
          label: 'Undo',
          run: () => undoAiQueue(zid).catch((e) => toast(e.message, 'error')),
        });
      }
      return note;
    }

    const wait = how === 'replace' ? startWait('play', zid, items[0].title || '', true, true) : null;
    try {
      await zoneOp(zid, async (t) => {
        if (how === 'replace') {
          startSending(wait, zid);
          const z = state.zones[zid] || {};
          const ev0 = evOf(zid);
          const st = await api('POST', `/zones/${encodeURIComponent(zid)}/load`, {
            items,
            index: 0,
            transport: 'playing',
            shuffle: false,
            repeat: z.repeat || 'off',
            radio: !!z.radio,
          }, { signal: t.signal });
          applyAnswer(st, ev0);
        } else {
          await api('POST', `/zones/${encodeURIComponent(zid)}/queue`, {
            items,
            at: 'end',
            replace: false,
            play: false,
          }, { signal: t.signal });
        }
      });
      aiUndoMap().set(zid, snap);
      syncAiControls();
      if (how === 'replace') startSent(wait);
      refreshQueue();
      if (state.view === 'queue') render();
      const note = how === 'replace' ? `Playing ${countOf(items.length, 'songs')}` : `Added ${countOf(items.length, 'songs')} to end of queue`;
      if (!askDialogVisible()) {
        toast(note, '', {
          label: 'Undo',
          run: () => undoAiQueue(zid).catch((e) => toast(e.message, 'error')),
        });
      }
      return note;
    } catch (e) {
      if (how === 'replace') startFail(e.message, !!rethrow, wait);
      else if (!rethrow) toast(e.message, 'error');
      if (rethrow) throw e;
      return false;
    }
  };

  const openAskDialog = (initialPrompt = '') => {
    if (!aiReady()) {
      toast('Set up AI in Settings first', 'error');
      return;
    }
    if (askDialogOpen && askDialogOpen.isConnected) {
      const inp = $('#aiinput', askDialogOpen);
      if (inp) inp.focus();
      return;
    }
    const zid = state.zone || BROWSER;
    const zObj = zid === BROWSER ? null : state.zones[zid];
    const zLabel = zid === BROWSER ? hereName() : ((zObj && zObj.name) || 'Zone');
    const sess = aiSessionMap().get(zid) || { reach: 'me', history: [], last: null, lastPrompt: '', applied: false, appliedHow: null, queueNote: '', savedLink: null, draftName: null };
    aiSessionMap().set(zid, sess);

    const openerEl = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
    const openerId = openerEl && openerEl.id ? openerEl.id : null;
    const restoreOpener = () => {
      const target = (openerEl && openerEl.isConnected ? openerEl : null)
        || (openerId ? $(`#${CSS.escape(openerId)}`, main) || $(`#${CSS.escape(openerId)}`) : null)
        || $('#askopen');
      if (target && target.isConnected && !target.hidden && !target.disabled && shown(target) && !target.closest('[inert]')) {
        target.focus({ preventScroll: true });
      }
    };

    const d = document.createElement('dialog');
    d.className = 'dialog wide ai-dialog';
    d.innerHTML = `<div class="ai-head"><h2>Ask for music</h2><button class="icon-btn" type="button" data-close aria-label="Close">${icon('close')}</button></div>`
      + `<p class="muted small ai-zone-note">For <strong>${esc(zLabel)}</strong> · ${esc(AI_DISCLOSURE_SHORT())}</p>`
      + (offers('pubky') || phoneMode() ? `<div class="chips ai-reach" role="radiogroup" aria-label="Tags from">${AI_REACHES.map(([k, l]) => `<button type="button" class="chip scope ${sess.reach === k ? 'on' : ''}" role="radio" aria-checked="${sess.reach === k}" data-aireach="${k}">${esc(l)}</button>`).join('')}</div>` : '')
      + `<form class="ai-form" id="aiformask"><input class="input" id="aiinput" placeholder="${sess.last ? 'e.g. fewer vocals' : 'e.g. rainy evening dub'}" value="${esc(initialPrompt)}" autocomplete="off"><button class="btn primary" id="aisubmit" type="submit">Ask</button><button class="btn ghost" id="aistop" type="button" hidden>Stop</button></form>`
      + `<div class="ai-loading" id="ailoading" hidden role="status"><span class="spin" aria-hidden="true"></span><span>Looking through your music…</span></div>`
      + `<div class="notice warn" id="aierr" role="alert" hidden></div>`
      + `<div id="airesult"></div>`;

    document.body.appendChild(d);
    askDialogOpen = d;
    let askCtrl = null;
    let running = false;

    const tr = { open: () => d.open, close: (fromBack) => done(fromBack) };
    const done = (fromBack, { restore = true } = {}) => {
      const hadFocus = d.contains(document.activeElement);
      if (running && askCtrl) {
        try { askCtrl.abort(); } catch { /* */ }
        api('POST', '/ai/stop').catch(() => {});
      }
      const k = transients.indexOf(tr);
      if (k >= 0) transients.splice(k, 1);
      if (d.open) { if (d.close) d.close(); else d.removeAttribute('open'); }
      d.remove();
      if (askDialogOpen === d) askDialogOpen = null;
      if (fromBack !== true) popTransient();
      if (restore && (hadFocus || lostFocus())) restoreOpener();
    };
    transients.push(tr);
    pushTransient();

    const inp = $('#aiinput', d);
    const submitBtn = $('#aisubmit', d);
    const stopBtn = $('#aistop', d);
    const loadEl = $('#ailoading', d);
    const errEl = $('#aierr', d);
    const resEl = $('#airesult', d);

    const setBusy = (on) => {
      const ae = document.activeElement;
      const onSubmit = ae === submitBtn;
      const onStop = ae === stopBtn;
      running = on;
      if (on) {
        stopBtn.hidden = false;
        // Move focus before hiding #aisubmit so keyboard users stay on Stop rather than dropping to body.
        if (onSubmit) stopBtn.focus({ preventScroll: true });
        submitBtn.hidden = true;
        submitBtn.disabled = true;
      } else {
        submitBtn.hidden = false;
        submitBtn.disabled = false;
        if (onStop) submitBtn.focus({ preventScroll: true });
        stopBtn.hidden = true;
      }
      loadEl.hidden = !on;
      inp.readOnly = on;
    };

    const currentQueueForAsk = () => {
      const q = zid === BROWSER ? state.browserQueue : (state.queueZone === zid ? state.queue : []);
      return (q || []).slice(0, 50).map((it) => ({
        uri: it.uri || '',
        track_id: it.track_id != null ? Number(it.track_id) : null,
        title: itemName(it),
        artist: it.artist || '',
      }));
    };

    const focusFirst = (sels) => {
      for (const sel of sels) {
        const el = $(sel, resEl) || $(sel, d);
        if (el && el.isConnected && !el.hidden && !el.disabled && shown(el)) {
          el.focus({ preventScroll: true });
          return true;
        }
      }
      return false;
    };

    const showErr = (msg) => {
      errEl.hidden = false;
      errEl.textContent = msg;
      errEl.scrollIntoView({ block: 'nearest' });
    };

    const keepResultFocus = (btn, targets, fn) => {
      const had = document.activeElement === btn || resEl.contains(document.activeElement);
      const act = watchAct(had, btn);
      errEl.hidden = true;
      return (async () => {
        try {
          await fn(() => {
            paintResult();
            if (had && !act.acted() && lostFocus()) focusFirst(targets);
          });
        } catch (er) {
          if (d.isConnected && d.open) {
            showErr((er && er.message) || 'That didn’t work; try again.');
            return;
          }
          throw er;
        } finally {
          act.stop();
        }
      })();
    };

    const paintResult = () => {
      const r = sess.last;
      if (!r) {
        resEl.innerHTML = aiUndoAvailable(zid)
          ? `<div class="ai-actions"><button class="btn ghost sm" type="button" id="aiundo">Undo last queue change</button></div>`
          : '';
        const u = $('#aiundo', resEl);
        if (u) u.onclick = () => keepResultFocus(u, ['#aisubmit'], async (redraw) => { await undoAiQueue(zid); redraw(); });
        return;
      }
      const hasExisting = !queueEmpty(zid);
      const hasPicks = Array.isArray(r.picks) && r.picks.length > 0;
      const canSaveAny = (can('collections') || can('owner_music')) && offers('collections');
      const canSaveCol = hasPicks && canSaveAny;
      const canSaveSmart = canSaveAny && !!r.suggested_rules;
      const waitingChoice = hasPicks && !sess.applied && hasExisting;
      const isQueueNote = /^(Queued|Playing|Added)\b/.test(sess.queueNote || '');
      const undoLabel = isQueueNote ? 'Undo' : 'Undo last queue change';
      const sl = sess.savedLink && sess.savedLink.id ? sess.savedLink : null;
      const openBtnHtml = sl ? `<button class="btn sm" type="button" id="${esc(sl.btnId)}">${icon('playlist')} Open collection</button>` : '';
      const undoBtnHtml = aiUndoAvailable(zid) ? `<button class="btn ghost sm" type="button" id="aiundo">${esc(undoLabel)}</button>` : '';
      const queueStatus = sess.queueNote || openBtnHtml || undoBtnHtml
        ? `<div class="ai-queue-status" role="status"><span class="muted small">${esc(sess.queueNote || '')}</span>${openBtnHtml || undoBtnHtml ? `<div class="ai-queue-acts">${openBtnHtml}${undoBtnHtml}</div>` : ''}</div>`
        : '';
      const saveName = sess.draftName != null ? sess.draftName : (r.title_suggestion || '');
      resEl.innerHTML = (sess.lastPrompt ? `<p class="muted small ai-asked">You asked: “${esc(sess.lastPrompt)}”</p>` : '')
        + `<p class="ai-reply">${esc(r.reply)}</p>`
        + (waitingChoice ? `<div class="ai-actions" role="group" aria-label="How to queue these songs"><button class="btn primary" type="button" id="aiplaynow">${icon('play')} Play now</button><button class="btn" type="button" id="aiaddend">${icon('plus')} Add to end</button></div>` : '')
        + (hasPicks ? `<div class="list ai-picks">${r.picks.map((p) => `<div class="list-row ai-pick-row">${aiCoverHtml(p.title, p.image)}<div class="grow"><div class="name">${esc(p.title)}</div><div class="sub">${esc(p.artist)}</div><div class="sub ai-pick-reason">${esc(p.reason)}</div></div><span class="muted small">${p.duration_ms ? fmt(p.duration_ms) : ''}</span></div>`).join('')}</div>` : '')
        + queueStatus
        + (canSaveCol || canSaveSmart ? `<div class="ai-actions ai-save-row">`
          + `<input class="input sm" id="aisavename" value="${esc(saveName)}" placeholder="Collection name" aria-label="Collection name">`
          + (canSaveCol ? `<button class="btn sm" type="button" id="aisavecol">${icon('playlist')} Save as collection</button>` : '')
          + (canSaveSmart ? `<button class="btn sm" type="button" id="aisavesmart">${icon('tag')} Keep it fresh</button>` : '')
          + `</div>` : '');

      const nameInp = $('#aisavename', resEl);
      if (nameInp) nameInp.oninput = () => { sess.draftName = nameInp.value; };

      const pn = $('#aiplaynow', resEl);
      if (pn) pn.onclick = () => keepResultFocus(pn, ['#aiundo', '#aisavecol', '#aisubmit'], async (redraw) => {
        const note = await applyAiPicks(zid, r.picks, 'replace', { rethrow: true });
        if (note) {
          sess.applied = true;
          sess.appliedHow = 'replace';
          sess.queueNote = note;
          sess.savedLink = null;
          redraw();
        }
      });
      const ae = $('#aiaddend', resEl);
      if (ae) ae.onclick = () => keepResultFocus(ae, ['#aiundo', '#aisavecol', '#aisubmit'], async (redraw) => {
        const note = await applyAiPicks(zid, r.picks, 'end', { rethrow: true });
        if (note) {
          sess.applied = true;
          sess.appliedHow = 'end';
          sess.queueNote = note;
          sess.savedLink = null;
          redraw();
        }
      });
      const oc = sl && $(`#${sl.btnId}`, resEl);
      if (oc) oc.onclick = () => {
        const view = sl.view;
        const targetId = sl.id;
        done(undefined, { restore: false });
        setView(view, targetId);
      };
      const un = $('#aiundo', resEl);
      if (un) un.onclick = () => keepResultFocus(un, ['#aiplaynow', '#aisavecol', '#aisavesmart', '#aisubmit'], async (redraw) => {
        if (await undoAiQueue(zid, true)) {
          sess.queueNote = 'Restored the previous queue.';
          sess.savedLink = null;
          redraw();
        }
      });
      const sc = $('#aisavecol', resEl);
      if (sc) sc.onclick = () => keepResultFocus(sc, ['#aisavecol', '#aisubmit'], async (redraw) => {
        const nameInp = $('#aisavename', resEl);
        const name = (nameInp && nameInp.value.trim()) || r.title_suggestion || 'AI Queue';
        const items = picksToQueueItems(r.picks);
        const body = sess.applied && sess.appliedHow === 'replace' && zid !== BROWSER
          ? { zone: zid, name }
          : { uris: items.map((it) => it.uri), name };
        const res = await api('POST', '/playlists/from-queue', body);
        if (res && res.playlist && res.playlist.summary) {
          const sum = res.playlist.summary;
          await collectionMade(sum);
          if (state.view === 'playlists') render();
          const skipped = Array.isArray(res.skipped) ? res.skipped.length : 0;
          const msg = skipped
            ? `Saved “${sum.name}”; ${countOf(skipped, 'songs')} left out`
            : `Saved private collection “${sum.name}”`;
          if (d.isConnected && d.open) {
            sess.queueNote = msg;
            sess.savedLink = sum.id ? { view: 'playlist', id: sum.id, btnId: 'aiopencol' } : null;
            redraw();
          } else {
            toast(msg, '', sum.id ? { label: 'Open collection', run: () => setView('playlist', sum.id) } : null);
          }
        }
      });
      const ss = $('#aisavesmart', resEl);
      if (ss) ss.onclick = () => keepResultFocus(ss, ['#aisavesmart', '#aisubmit'], async (redraw) => {
        const nameInp = $('#aisavename', resEl);
        const name = (nameInp && nameInp.value.trim()) || r.title_suggestion || 'AI Smart Collection';
        const created = await api('POST', '/smart', { ...r.suggested_rules, name });
        if (state.view === 'playlists') render();
        const msg = `Saved “${(created && created.name) || name}”. It stays up to date.`;
        if (d.isConnected && d.open) {
          sess.queueNote = msg;
          sess.savedLink = created && created.id ? { view: 'smart', id: created.id, btnId: 'aiopensmart' } : null;
          redraw();
        } else {
          toast(msg, '', created && created.id ? { label: 'Open collection', run: () => setView('smart', created.id) } : null);
        }
      });
    };

    paintResult();

    $$('[data-aireach]', d).forEach((b) => {
      b.onclick = () => {
        sess.reach = b.dataset.aireach;
        $$('[data-aireach]', d).forEach((x) => {
          const on = x === b;
          x.classList.toggle('on', on);
          x.setAttribute('aria-checked', String(on));
        });
      };
    });

    stopBtn.onclick = () => {
      const hadStop = document.activeElement === stopBtn || lostFocus();
      if (askCtrl) {
        try { askCtrl.abort(); } catch { /* */ }
      }
      api('POST', '/ai/stop').catch(() => {});
      setBusy(false);
      showErr('Stopped.');
      if (hadStop) {
        // Avoid opening the phone soft keyboard when Stop is tapped by touch.
        const to = keyedLast || shellMode() !== 'phone' ? inp : submitBtn;
        to.focus({ preventScroll: true });
      }
    };

    $('#aiformask', d).onsubmit = async (e) => {
      e.preventDefault();
      if (running) return;
      const prompt = inp.value.trim();
      if (!prompt) { inp.focus(); return; }
      errEl.hidden = true;
      setBusy(true);
      askCtrl = new AbortController();
      try {
        const res = await api('POST', '/ai/ask', {
          prompt,
          reach: sess.reach,
          queue: currentQueueForAsk(),
          history: sess.history,
        }, { signal: askCtrl.signal });
        sess.history.push({ role: 'user', text: prompt }, { role: 'assistant', text: res.reply });
        if (sess.history.length > 8) sess.history = sess.history.slice(-8);
        sess.last = res;
        sess.lastPrompt = prompt;
        sess.applied = false;
        sess.appliedHow = null;
        sess.queueNote = '';
        sess.savedLink = null;
        sess.draftName = res.title_suggestion || '';
        inp.value = '';
        inp.placeholder = 'e.g. fewer vocals';
        if (queueEmpty(zid)) {
          try {
            const note = await applyAiPicks(zid, res.picks, 'replace', { rethrow: true });
            if (note) {
              sess.applied = true;
              sess.appliedHow = 'replace';
              sess.queueNote = note;
            }
          } catch (applyErr) {
            const msg = (applyErr && applyErr.message) || 'Could not queue songs';
            if (d.isConnected && d.open) {
              showErr(msg);
            } else {
              toast(msg, 'error');
            }
          }
        }
        paintResult();
      } catch (er) {
        if (er && er.name === 'AbortError') return;
        showErr((er && er.message) || 'Could not ask the AI server.');
      } finally {
        setBusy(false);
        askCtrl = null;
      }
    };

    $('[data-close]', d).onclick = () => done();
    d.addEventListener('cancel', (ev) => { ev.preventDefault(); done(); });
    showFieldDialog(d, inp, {});
  };

  const aiCoverHtml = (title, img) => `<span class="thumbwrap">${rowMono(title)}${safeImg(img) ? `<img class="thumb" src="${esc(safeImg(img))}" alt="" loading="lazy" data-err="remove">` : ''}</span>`;
  const AI_DISCLOSURE_SHORT = () => 'Sends your request, queue, library summary, and matching song details (titles, artists, albums, years, lengths, tags); no Pubky names or keys.';
  const AI_TAG_DISCLOSURE_SHORT = () => 'Sends song titles, artists, albums, years, catalogue and existing tags, and your tag spellings.';
  { const ao = $('#askopen'); if (ao) ao.onclick = () => openAskDialog(); }
