  // Tagging in one tap, suggestions in order (mine -> following -> genre), D1 first-tag public
  // notice, and the "Your tags" page (/tags) for rename / merge / remove.
  const TAG_D1_KEY = 'pm.tagPublicNoticeSeen';
  const hasSeenTagNotice = () => { try { return localStorage.getItem(TAG_D1_KEY) === '1'; } catch { return false; } };
  const markTagNoticeSeen = () => { try { localStorage.setItem(TAG_D1_KEY, '1'); } catch { /* private mode */ } };
  const canTag = () => offers('tags') && !signedOut() && !accountForgotten && (isOwner() || isListener());
  const invalidateTagCaches = () => {
    if (typeof tagLabels !== 'undefined' && tagLabels) tagLabels.mine = null;
    if (typeof homeCache !== 'undefined' && homeCache && homeCache.clear) homeCache.clear();
  };

  const trackTagTarget = (t) => {
    if (!t) return null;
    if (t.track_id != null) return { track_id: Number(t.track_id) };
    if (t.id != null && (typeof t.id === 'number' || /^\d+$/.test(String(t.id)))) return { track_id: Number(t.id) };
    if (t.id && /^lib-\d+$/.test(String(t.id))) return { track_id: Number(String(t.id).slice(4)) };
    const u = t.page || t.canonical_uri || (t.id && typeof uriOf === 'function' ? uriOf('song', t.id) : null) || (/^https?:\/\//.test(t.uri || '') ? t.uri : null);
    return u ? { uri: u } : null;
  };

  const tagTargetQs = (target) => new URLSearchParams(Object.entries(target).map(([k, v]) => [k, String(v)])).toString();

  const tagNoticeHtml = () => (hasSeenTagNotice() ? '' : '<p class="muted small tag-d1" role="note">Tags are public on Pubky so others can find your picks. Nothing is added until you tap one.</p>');

  // Renders suggestion chips strictly ordered: mine -> following -> genre.
  const tagSuggestionsHtml = (sug) => {
    if (!sug) return '';
    const groups = [
      ['mine', 'Your tags', sug.mine || []],
      ['following', 'From people you follow', sug.following || []],
      ['genre', 'From file', sug.genres || []],
    ].filter(([, , list]) => list.length);
    if (!groups.length) return '';
    return `<div class="tag-sugg-groups">${groups.map(([origin, heading, list]) => `<div class="tag-sugg-group" data-torigin="${origin}"><span class="muted small tag-sugg-lbl">${heading}</span><div class="chips">${list.slice(0, 12).map((s) => {
      const hint = origin === 'following' && s.by && s.by.length ? `Tagged by ${s.by.map(shortKey).join(', ')}` : origin === 'mine' ? `Used ${countOf(s.count || 1, 'times')}` : 'Genre from file metadata';
      return `<button type="button" class="chip tag-sugg tag-sugg-${origin}" data-tsugg="${esc(s.label)}" title="${esc(hint)}"><span class="tag-plus" aria-hidden="true">+</span>#${esc(s.label)}</button>`;
    }).join('')}</div></div>`).join('')}</div>`;
  };

  const bindTagSuggestions = (box, onPick) => {
    $$('[data-tsugg]', box).forEach((b) => {
      b.onclick = async () => {
        if (b.disabled) return;
        const label = b.dataset.tsugg;
        b.disabled = true; b.setAttribute('aria-busy', 'true');
        try {
          await onPick(label, b);
        } finally {
          if (b.isConnected) { b.disabled = false; b.removeAttribute('aria-busy'); }
        }
      };
    });
  };

  const sendBulkOrSingle = async (picked, label) => {
    const trackIds = []; const uris = [];
    for (const t of picked) {
      const ref = trackTagTarget(t);
      if (!ref) continue;
      if (ref.track_id != null) trackIds.push(ref.track_id);
      else if (ref.uri) uris.push(ref.uri);
    }
    let added = 0; let skipped = 0; let firstErr = null;
    const oneByOne = async () => {
      for (const id of trackIds) {
        try { await api('PUT', '/tags', { track_id: id, label }); added++; } catch (e) { if (!firstErr) firstErr = e; skipped++; }
      }
    };
    if (trackIds.length) {
      try {
        const r = await api('POST', '/tags/bulk', { track_ids: trackIds, label });
        added += (r.tagged || 0) + (r.already || 0) + (r.added || 0);
        skipped += r.skipped_no_identity || 0;
      } catch (e) {
        if (e && e.status === 404) await oneByOne(); else throw e;
      }
    }
    for (const uri of uris) {
      try { await api('PUT', '/tags', { uri, label }); added++; } catch (e) { if (!firstErr) firstErr = e; skipped++; }
    }
    if (added === 0 && firstErr) throw firstErr;
    return { added, skipped, total: trackIds.length + uris.length };
  };

  // One-tap Tag dialog for a single song/album/artist target or several selected songs.
  const openTagDialog = (targetOrList, title, { onChanged, onDone } = {}) => new Promise((resolve) => {
    if (!canTag()) { resolve(false); return; }
    const multi = Array.isArray(targetOrList);
    const items = multi ? targetOrList : null;
    const target = multi ? null : targetOrList;
    if (!multi && !target) { toast('Nothing to tag for this item'); resolve(false); return; }

    const d = document.createElement('dialog'); d.className = 'dialog tagdialog';
    d.innerHTML = `<div class="tagdlg-head"><h2>Tag ${esc(title || (multi ? `${items.length} songs` : 'item'))}</h2><button type="button" class="icon-btn" id="tdclose" aria-label="Close">${icon('close')}</button></div>
      <div id="tdbody"><p class="muted small"><span class="spin"></span> Loading tags…</p></div>
      <div id="tdnotice"></div>
      <div id="tdsugg"></div>
      <form class="toolbar tagdlg-form" id="tdform"><input class="input" id="tdinput" placeholder="New tag…" maxlength="20" autocomplete="off" aria-label="Add a new tag"><button class="btn primary" type="submit" id="tdadd">${multi ? 'Tag songs' : 'Add tag'}</button></form>
      <p class="muted small" id="tdmsg" role="status"></p>`;
    document.body.appendChild(d);

    let closed = false; let changed = false;
    const tr = { open: () => d.open, close: (fromBack) => finish(fromBack) };
    const finish = (fromBack) => {
      if (closed) return; closed = true;
      const k = transients.indexOf(tr); if (k >= 0) transients.splice(k, 1);
      if (d.open) { if (d.close) d.close(); else d.removeAttribute('open'); }
      d.remove();
      if (fromBack !== true) popTransient();
      if (onDone) onDone(changed);
      resolve(changed);
    };
    transients.push(tr); pushTransient();
    $('#tdclose', d).onclick = () => finish();
    d.addEventListener('cancel', (e) => { e.preventDefault(); finish(); });

    let applied = []; let sugg = null; let hsState = null; let dlgGen = 0;
    const paint = (refocusLbl = null) => {
      if (!d.isConnected) return;
      const notice = $('#tdnotice', d);
      if (notice) notice.innerHTML = tagNoticeHtml();
      const body = $('#tdbody', d);
      const hsNote = hsState && (!hsState.connected || hsState.lost)
        ? `<p class="muted small warn-text">${hsState.lost ? 'Approve this node again in Ring to save your tags.' : 'Connect your homeserver to keep your own tags.'} <button type="button" class="btn sm ghost" data-tdconnect>${hsState.lost ? 'Approve again' : 'Connect'}</button></p>`
        : '';
      if (multi) {
        body.innerHTML = applied.length ? `<div class="chips" role="list" aria-label="Tags added now">${applied.map((l) => tagChip(l, { own: true })).join('')}</div>` : '<p class="muted small">Tap a suggested tag below or type one.</p>';
      } else {
        body.innerHTML = hsNote + (applied.length
          ? `<div class="chips" role="list" aria-label="Current tags">${applied.map((t) => tagChip(t.label, { own: true, del: `data-tdrm="${esc(t.label)}"`, title: `Open #${t.label}`, attrs: `data-tdopen="${esc(t.label)}"` })).join('')}</div>`
          : '<p class="muted small">No tags on this yet. Tap a suggestion or add one below.</p>');
        const dc = $('[data-tdconnect]', body);
        if (dc) dc.onclick = async () => { if (await homeserverDialog(!!(hsState && hsState.lost))) loadDlg(); };
        $$('[data-tdopen]', body).forEach((b) => b.onclick = () => { const lbl = b.dataset.tdopen; finish(); setView('tag', lbl); });
        $$('[data-tdrm]', body).forEach((b) => {
          b.onclick = async () => {
            const lbl = b.dataset.tdrm;
            const rmBtns = $$('[data-tdrm]', body);
            const idx = rmBtns.indexOf(b);
            const nextFocus = rmBtns[idx + 1]?.dataset?.tdrm || rmBtns[idx - 1]?.dataset?.tdrm || null;
            b.disabled = true;
            try {
              await api('DELETE', `/tags?${tagTargetQs({ ...target, label: lbl })}`);
              applied = applied.filter((t) => t.label !== lbl);
              changed = true;
              invalidateTagCaches();
              if (sugg) sugg = await api('GET', `/tags/suggestions?${tagTargetQs(target)}`).catch(() => sugg);
              paint(nextFocus);
              if (onChanged) onChanged();
            } catch (er) { if (d.isConnected) { b.disabled = false; $('#tdmsg', d).textContent = er.message; } }
          };
        });
      }
      const suggBox = $('#tdsugg', d);
      if (suggBox) {
        suggBox.innerHTML = tagSuggestionsHtml(sugg);
        bindTagSuggestions(suggBox, applyLabel);
      }
      if ((refocusLbl !== null && d.contains(document.activeElement)) || (refocusLbl && document.activeElement === document.body)) {
        const to = $(`[data-tdrm="${CSS.escape(refocusLbl)}"]`, d) || $('[data-tsugg]', d) || $('#tdinput', d);
        if (to) to.focus({ preventScroll: true });
      }
    };

    const removeFromSug = (lbl) => {
      if (!sugg) return;
      const clean = lbl.trim().replace(/^#+/, '').toLowerCase();
      for (const k of ['mine', 'following', 'genres']) sugg[k] = (sugg[k] || []).filter((x) => x.label !== clean);
    };

    const applyLabel = async (raw) => {
      const label = raw.trim().replace(/^#+/, '').toLowerCase();
      if (!label) return;
      const msg = $('#tdmsg', d); if (msg) msg.textContent = '';
      if (multi) {
        const res = await sendBulkOrSingle(items, label);
        if (res.added > 0) {
          changed = true;
          markTagNoticeSeen(); invalidateTagCaches();
          toast(`Tagged ${countOf(res.added, 'songs')} #${label}${res.skipped ? ` (${res.skipped} unmatched)` : ''}`);
          if (onChanged) onChanged();
          finish();
        } else if (msg) {
          msg.textContent = `No songs tagged (${res.skipped} need a MusicBrainz match first).`;
        }
      } else {
        const r = await api('PUT', '/tags', { ...target, label });
        changed = true;
        markTagNoticeSeen(); invalidateTagCaches();
        if (!applied.some((x) => x.label === label)) applied.push({ label, uri: r.uri || '', pending: !!r.pending });
        removeFromSug(label);
        if (msg) msg.textContent = `Tagged #${label}`;
        paint();
        if (onChanged) onChanged();
      }
    };

    $('#tdform', d).onsubmit = async (e) => {
      e.preventDefault();
      const inp = $('#tdinput', d); const btn = $('#tdadd', d);
      const val = inp.value.trim(); if (!val) { inp.focus(); return; }
      inp.disabled = true; btn.disabled = true;
      try {
        await applyLabel(val);
        if (d.isConnected) inp.value = '';
      } catch (er) {
        const msg = $('#tdmsg', d); if (msg) msg.textContent = er.message;
      } finally {
        if (d.isConnected) { inp.disabled = false; btn.disabled = false; inp.focus(); }
      }
    };

    showFieldDialog(d, $('#tdinput', d));

    const loadDlg = async () => {
      const mine = ++dlgGen;
      try {
        if (multi) {
          const firstRef = items.map(trackTagTarget).find(Boolean);
          sugg = firstRef ? await api('GET', `/tags/suggestions?${tagTargetQs(firstRef)}`).catch(() => ({ mine: [], following: [], genres: [] })) : { mine: [], following: [], genres: [] };
        } else {
          const qs = tagTargetQs(target);
          const [cur, sug] = await Promise.all([
            api('GET', `/tags?${qs}`),
            api('GET', `/tags/suggestions?${tagTargetQs(target)}`).catch(() => ({ mine: [], following: [], genres: [] })),
          ]);
          if (mine !== dlgGen) return;
          applied = cur.tags || [];
          hsState = cur.homeserver || null;
          sugg = sug;
        }
        paint();
      } catch (er) {
        if (d.isConnected && mine === dlgGen) $('#tdbody', d).innerHTML = `<p class="muted small warn-text">${esc(er.message)}</p>`;
      }
    };
    loadDlg();
  });

  // "Your tags" management page (/tags): counts, filter, rename, merge, remove (owner & listener).
  let yourTagsGen = 0;
  const renderYourTagsPage = async (apiFn) => {
    const mine = ++yourTagsGen;
    const live = () => state.view === 'tags' && mine === yourTagsGen;
    const again = redrawing('tags');
    const keep = again ? keepPlace(main) : null;
    const prevFilter = again ? ($('#filter', main)?.value || '') : '';
    const prevAct = again && main.contains(document.activeElement) ? document.activeElement : null;
    const prevFocusKey = prevAct?.dataset?.ytrename ? ['rename', prevAct.dataset.ytrename]
      : prevAct?.dataset?.ytdel ? ['del', prevAct.dataset.ytdel]
        : prevAct?.dataset?.ytpick ? ['pick', prevAct.dataset.ytpick]
          : prevAct?.dataset?.ytopen ? ['open', prevAct.dataset.ytopen]
            : prevAct?.id === 'filter' ? ['filter', '']
              : prevAct?.id === 'ytmerge' ? ['merge', ''] : null;
    if (!again) loading();
    const hsNoteOf = (hs) => {
      if (!hs) return '';
      if (!hs.connected) return '<div class="notice" id="hsnote"><p>Your tags live on your own homeserver. Connect it once to keep your tags synced.</p><button class="btn primary" data-hsconnect>Connect your homeserver</button></div>';
      if (hs.lost) return '<div class="notice warn" role="alert" id="hsnote"><p>Your homeserver no longer lets this node in. Reconnect to edit your tags.</p><button class="btn" data-hsconnect>Approve again</button></div>';
      if (hs.pending) return `<p class="muted small" id="hsnote" role="status">${countOf(hs.pending, 'changes')} wait until your homeserver answers.</p>`;
      return '';
    };

    let data;
    try {
      data = await apiFn('GET', '/tags?include_pending=1');
    } catch (e) {
      if (!live()) return;
      main.innerHTML = backBtn('genres', 'Genres') + pageHead('Your tags') + failedHtml(e);
      $('[data-back]', main).onclick = () => goBack('genres');
      retryOn(main, () => render());
      return;
    }
    if (!live()) return;

    const byLabel = new Map();
    for (const row of (data.tags || [])) {
      const cur = byLabel.get(row.label) || { label: row.label, count: 0, pending: 0 };
      cur.count++;
      if (row.pending) cur.pending++;
      byLabel.set(row.label, cur);
    }
    const entries = [...byLabel.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    const selected = new Set();

    const drawList = () => {
      const q = ($('#filter', main)?.value || '').trim().toLowerCase();
      const shown = q ? entries.filter((x) => x.label.includes(q)) : entries;
      const list = $('#yourtags', main); if (!list) return;
      if (!shown.length) {
        list.innerHTML = entries.length ? '<p class="muted small">No matching tags.</p>' : emptyState('tag', 'No tags yet', 'Tap any song, album or artist to add your first public tag.');
      } else {
        list.innerHTML = shown.map((t) => `<div class="list-row yourtag-row" data-ytrow="${esc(t.label)}">
          <label class="selbox yourtag-sel"><input type="checkbox" data-ytpick="${esc(t.label)}" ${selected.has(t.label) ? 'checked' : ''} aria-label="Select #${esc(t.label)}"></label>
          <button type="button" class="yourtag-open grow" data-ytopen="${esc(t.label)}" title="Open #${esc(t.label)}"><span class="name">#${esc(t.label)}</span><span class="sub">${countOf(t.count, 'items')}${t.pending ? ` · ${t.pending} waiting for match` : ''}</span></button>
          <div class="row-actions yourtag-acts">
            <button type="button" class="btn sm ghost" data-ytrename="${esc(t.label)}">Rename</button>
            <button type="button" class="btn sm ghost danger-text" data-ytdel="${esc(t.label)}">Remove</button>
          </div>
        </div>`).join('');
      }
      const mb = $('#ytmerge', main);
      if (mb) { mb.disabled = selected.size < 2; mb.textContent = selected.size >= 2 ? `Merge ${selected.size} tags…` : 'Merge…'; }
      const c = $('.page-head .count', main);
      if (c) c.dataset.filtered = q ? `${fmtCount(shown.length)} shown` : '';

      $$('[data-ytpick]', list).forEach((cb) => {
        cb.onchange = () => {
          if (cb.checked) selected.add(cb.dataset.ytpick); else selected.delete(cb.dataset.ytpick);
          const m = $('#ytmerge', main);
          if (m) { m.disabled = selected.size < 2; m.textContent = selected.size >= 2 ? `Merge ${selected.size} tags…` : 'Merge…'; }
        };
      });
      $$('[data-ytopen]', list).forEach((b) => b.onclick = () => setView('tag', b.dataset.ytopen));
      $$('[data-ytrename]', list).forEach((b) => b.onclick = async () => {
        const from = b.dataset.ytrename;
        const r = await choiceDialog({
          title: `Rename #${from}`,
          text: 'All items with this tag get the new tag before the old tag is removed.',
          field: { label: 'New tag name', value: from },
          choices: [{ label: 'Rename', value: true, primary: true }],
        });
        if (!r || !r.text) return;
        const to = r.text.trim();
        if (!to || to.toLowerCase() === from) return;
        try {
          const rep = await apiFn('POST', '/tags/rename', { from, to });
          invalidateTagCaches();
          toast(`Renamed #${from} to #${rep.to} (${countOf(rep.updated, 'items')})`);
          render();
        } catch (er) {
          toast(er.message, 'error');
        }
      });
      $$('[data-ytdel]', list).forEach((b) => b.onclick = async () => {
        const lbl = b.dataset.ytdel;
        const item = entries.find((x) => x.label === lbl);
        const ok = await choiceDialog({
          title: `Remove #${lbl}?`,
          text: `Deletes the public tag #${lbl} from ${countOf(item ? item.count : 1, 'items')}.`,
          choices: [{ label: 'Remove', value: true, primary: true, danger: true }],
        });
        if (!ok) return;
        try {
          await apiFn('DELETE', `/tags?label=${encodeURIComponent(lbl)}`);
          invalidateTagCaches();
          toast(`Removed #${lbl}`);
          render();
        } catch (er) {
          toast(er.message, 'error');
        }
      });
    };

    const controls = `${entries.length > 6 ? filterBox('Filter your tags') : ''}${entries.length >= 2 ? '<button type="button" class="btn sm" id="ytmerge" disabled>Merge…</button>' : ''}`;
    main.innerHTML = backBtn('genres', 'Genres') + pageHead('Your tags', entries.length, controls) + hsNoteOf(data.homeserver) + '<div class="list yourtags-list" id="yourtags"></div>';
    $('[data-back]', main).onclick = () => goBack('genres');
    const hc = $('[data-hsconnect]', main);
    if (hc) hc.onclick = async () => { if (await homeserverDialog(!!(data.homeserver && data.homeserver.lost))) render(); };
    const f = $('#filter', main);
    if (f) {
      if (prevFilter) f.value = prevFilter;
      f.oninput = drawList;
      f.onkeydown = (e) => { if (e.key === 'Escape') { f.value = ''; drawList(); f.blur(); } };
    }
    const mb = $('#ytmerge', main);
    if (mb) {
      mb.onclick = async () => {
        const sources = [...selected];
        if (sources.length < 2) return;
        const r = await choiceDialog({
          title: `Merge ${sources.length} tags`,
          text: `Combining ${sources.map((s) => `#${s}`).join(', ')}. Writes the kept tag to every item first before removing the others.`,
          field: { label: 'Keep or enter target tag name', value: sources[0] },
          choices: [{ label: 'Merge tags', value: true, primary: true }],
        });
        if (!r || !r.text) return;
        try {
          const rep = await apiFn('POST', '/tags/merge', { sources, to: r.text.trim() });
          invalidateTagCaches();
          toast(`Merged into #${rep.to} (${countOf(rep.removed, 'tags')} updated)`);
          render();
        } catch (er) {
          toast(er.message, 'error');
        }
      };
    }
    drawList();
    if (keep) keep();
    if (prevFocusKey && (!document.activeElement || document.activeElement === document.body)) {
      const [kind, k] = prevFocusKey;
      const escK = k ? CSS.escape(k) : '';
      const to = kind === 'filter' ? $('#filter', main)
        : kind === 'merge' ? $('#ytmerge', main)
          : kind === 'rename' ? $(`[data-ytrename="${escK}"]`, main) || $('[data-ytrename]', main)
            : kind === 'del' ? $(`[data-ytdel="${escK}"]`, main) || $('[data-ytdel]', main)
              : kind === 'pick' ? $(`[data-ytpick="${escK}"]`, main) || $('[data-ytpick]', main)
                : $(`[data-ytopen="${escK}"]`, main) || $('[data-ytopen]', main);
      if (to) to.focus({ preventScroll: true });
    }
    state.drawnPage = 'tags';
  };
