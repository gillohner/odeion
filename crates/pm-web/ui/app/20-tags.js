  // Tagging in one tap, suggestions in order (mine -> following -> genre), D1 first-tag public
  // notice, and the "Your tags" page (/tags) for rename / merge / remove.
  // (the notice belongs to the person: it goes with the account, ACCOUNT_KEYS)
  const TAG_D1_KEY = 'pm.tagPublicNoticeSeen';
  const hasSeenTagNotice = () => { try { return localStorage.getItem(TAG_D1_KEY) === '1'; } catch { return false; } };
  const markTagNoticeSeen = () => { try { localStorage.setItem(TAG_D1_KEY, '1'); } catch { /* private mode */ } };
  const canTag = () => offers('tags') && !signedOut() && !accountForgotten && !(state.me && (state.me.role === 'party_guest' || state.me.role === 'guest')) && (can('own') || can('owner_music'));
  const cleanTag = (raw) => String(raw || '').trim().replace(/^#+/, '').toLowerCase();
  const invalidateTagCaches = () => {
    if (typeof tagLabels !== 'undefined' && tagLabels) { tagLabels.mine = null; tagLabels.p = null; }
    if (typeof homeCache !== 'undefined' && homeCache && homeCache.clear) homeCache.clear();
  };
  const forgetSuggestedCaches = () => {
    invalidateTagCaches();
    if (typeof searchRuns !== 'undefined' && searchRuns) searchRuns.clear();
    if (typeof npTagSug !== 'undefined') npTagSug = null;
  };

  const trackTagTarget = (t) => {
    if (!t) return null;
    if (t.track_id != null) return { track_id: Number(t.track_id) };
    if (t.id != null && (typeof t.id === 'number' || /^\d+$/.test(String(t.id)))) return { track_id: Number(t.id) };
    if (t.id && /^lib-\d+$/.test(String(t.id))) return { track_id: Number(String(t.id).slice(4)) };
    const u = t.page || t.url || t.canonical_uri || (t.id && typeof uriOf === 'function' ? uriOf('song', t.id) : null) || (/^https?:\/\//.test(t.uri || '') ? t.uri : null);
    return u ? { uri: u } : null;
  };

  const tagTargetQs = (target) => new URLSearchParams(Object.entries(target).map(([k, v]) => [k, String(v)])).toString();

  // (`picks`: suggestions are on screen. Without any, "until you tap one" would point at nothing)
  // (a node not signed in with Pubky: a tag goes public with the sync after the sign-in. What this page last heard can
  // be out of date, signed in from another device since, so the words are true then too: no "stays on this node".
  // A listener tags through their own homeserver, and phone mode starts with a sign-in)
  const beforeSignIn = () => !isListener() && !phoneMode() && state.pubkyUser === null && !!state.pubkyStatus && !state.pubkyStatus.user;
  const tagNoticeHtml = (picks = true) => (hasSeenTagNotice() ? '' : `<p class="muted small tag-d1" role="note">Tags are public on Pubky${beforeSignIn() ? ' once you are signed in,' : ''} so others can find your picks.${picks ? ' Nothing is added until you tap one.' : ''}</p>`);

  // Keeps a pressed control's busy() mark across redraws while its async change is in flight.
  const trackBusyJob = (jobs, key, sel, ev, fn, extra = null) => {
    if (!key) return fn();
    const cur = jobs.get(key);
    if (cur && cur.p) return cur.p;
    let done;
    const p = new Promise((res) => { done = res; });
    const job = { ...(extra || {}), sel, p, at: Date.now(), ev: ev || { type: 'saving' } };
    jobs.set(key, job);
    let out;
    try { out = fn(); } catch (e) { if (jobs.get(key) === job) jobs.delete(key); done(); throw e; }
    return Promise.resolve(out).finally(() => {
      if (jobs.get(key) === job) jobs.delete(key);
      done();
    });
  };
  const tagSuggsOf = (root, label) => {
    if (!root || label == null || label === '') return [];
    const want = cleanTag(label);
    return $$('[data-tsugg]', root).filter((b) => (want ? cleanTag(b.dataset.tsugg) === want : b.dataset.tsugg === label));
  };
  const reapplyBusyJobs = (root, jobs, match = null) => {
    if (!root) return;
    for (const job of jobs.values()) {
      if (!job.sel || !job.p || (match && !match(job))) continue;
      const els = typeof job.sel === 'function' ? job.sel(root) : $$(job.sel, root);
      const ev = job.at != null ? { type: 'redrawn', at: job.at } : job.ev;
      els.forEach((el) => { if (!BUSY.has(el)) busy(el, () => job.p, ev); });
    }
  };

  // Canonical spelling key so user's applied variant (`dnb`) hides duplicates (`drum-and-bass`).
  const tagConceptKey = (raw) => {
    const s = cleanTag(raw).replace(/[-_\s&+.'`]/g, '');
    if (['dnb', 'drumnbass', 'drumandbass', 'drumsnbass'].includes(s)) return 'drumandbass';
    if (['rnb', 'rhythmnblues', 'rhythmandblues'].includes(s)) return 'rhythmandblues';
    if (['idm', 'intelligentdancemusic'].includes(s)) return 'idm';
    if (['ukg', 'ukgarage'].includes(s)) return 'ukgarage';
    if (['altrock', 'alternativerock'].includes(s)) return 'alternativerock';
    if (['lofi', 'lowfi'].includes(s)) return 'lofi';
    return s || cleanTag(raw);
  };

  // Suggestions without the tags already there (`own`: their labels, in any case)
  const newTagsOnly = (sug, own) => {
    if (!sug) return sug;
    const has = new Set(own.map(cleanTag));
    const hasKeys = new Set(own.map(tagConceptKey));
    const keep = (l) => (l || []).filter((s) => !has.has(cleanTag(s.label)));
    const keepRanked = (l) => {
      const seen = new Set(hasKeys);
      const out = [];
      for (const s of (l || [])) {
        const lb = cleanTag(s && s.label);
        const k = tagConceptKey(lb);
        if (!lb || has.has(lb) || seen.has(k)) continue;
        seen.add(k);
        out.push(s);
        if (out.length >= 8) break;
      }
      return out;
    };
    return {
      ...sug,
      ...(Array.isArray(sug.ranked) ? { ranked: keepRanked(sug.ranked) } : {}),
      mine: keep(sug.mine),
      following: keep(sug.following),
      network: keep(sug.network),
      suggested: keep(sug.suggested),
      genres: keep(sug.genres),
    };
  };

  // Renders unified ranked chips (up to 8, same chips, no text) when the node supplies `ranked`,
  // falling back to grouped order for older nodes and fixtures.
  const tagSuggestionsHtml = (sug) => {
    if (!sug) return '';
    if (Array.isArray(sug.ranked)) {
      const top = sug.ranked.slice(0, 8);
      if (!top.length) return '';
      return `<div class="chips">${top.map((s) => `<button type="button" class="chip" data-tsugg="${esc(s.label)}" title="#${esc(s.label)}"><span class="tag-plus" aria-hidden="true">+</span>#${esc(s.label)}</button>`).join('')}</div>`;
    }
    const usedByPeople = new Set([...(sug.mine || []), ...(sug.following || []), ...(sug.network || [])].map((x) => x && x.label ? cleanTag(x.label) : '').filter(Boolean));
    const pinakes = [];
    const seen = new Set(usedByPeople);
    for (const s of (sug.suggested || [])) {
      const k = s && s.label ? cleanTag(s.label) : '';
      if (k && !seen.has(k)) { seen.add(k); pinakes.push(s); }
    }
    const groups = [
      ['mine', 'Your tags', sug.mine || []],
      ['following', 'From people you follow', sug.following || []],
      ['network', null, sug.network || []],
      ['plain', null, pinakes],
      ['genre', 'From file', sug.genres || []],
    ].filter(([, , list]) => list.length);
    if (!groups.length) return '';
    return `<div class="tag-sugg-groups">${groups.map(([origin, heading, list]) => {
      if (origin === 'plain' || origin === 'network') {
        return `<div class="chips">${list.slice(0, 12).map((s) => `<button type="button" class="chip" data-tsugg="${esc(s.label)}" title="#${esc(s.label)}"><span class="tag-plus" aria-hidden="true">+</span>#${esc(s.label)}</button>`).join('')}</div>`;
      }
      return `<div class="tag-sugg-group" data-torigin="${origin}"><span class="muted small tag-sugg-lbl">${heading}</span><div class="chips">${list.slice(0, 12).map((s) => {
        const hint = origin === 'following' && s.by && s.by.length
          ? `Tagged by ${s.by.map(shortKey).join(', ')}`
          : origin === 'mine'
            ? `Used ${countOf(s.count || 1, 'times')}`
            : 'Genre from file metadata';
        return `<button type="button" class="chip tag-sugg tag-sugg-${origin}" data-tsugg="${esc(s.label)}" title="${esc(hint)}"><span class="tag-plus" aria-hidden="true">+</span>#${esc(s.label)}</button>`;
      }).join('')}</div></div>`;
    }).join('')}</div>`;
  };

  const bindTagSuggestions = (box, onPick) => {
    $$('[data-tsugg]', box).forEach((b) => {
      b.onkeydown = heldKey; // (held down, Enter would send a refused tag again and again)
      b.onclick = async (e) => {
        // (busy() in 01-toast-busy-api.js marks it during the request; marks set here as well would stay after a failure)
        try {
          await onPick(b.dataset.tsugg, b, e);
        } catch (er) {
          toast(er.message, 'error');
        }
      };
    });
  };

  // One label on several songs. Library songs go in one request to a path an older node doesn't have
  // (404: one by one): its /tags/bulk would take a list it can't read for the whole library.
  // Resolves { added, waiting, unmatched, failed, err, stopped }.
  const sendBulkOrSingle = async (picked, label) => {
    const ids = []; const uris = []; const out = { added: 0, waiting: 0, later: 0, refused: 0, unmatched: 0, failed: 0, err: null, stopped: false };
    for (const t of picked) {
      const ref = trackTagTarget(t);
      if (!ref) out.unmatched++;
      else if (ref.track_id != null) ids.push(ref.track_id);
      else uris.push(ref.uri);
    }
    const oneByOne = async (refs) => {
      for (const [k, ref] of refs.entries()) {
        try { await api('PUT', '/tags', { ...ref, label }); out.added++; } catch (e) {
          if (!out.err) out.err = e;
          // (no homeserver to keep them: asked once, not once for each song)
          if (e.body && e.body.needs_connect) { out.stopped = true; out.failed += refs.length - k; return; }
          out.failed++;
        }
      }
    };
    for (let k = 0; k < ids.length && !out.stopped; k += 2000) {
      const some = ids.slice(k, k + 2000);
      try {
        const r = await api('POST', '/tags/tracks', { track_ids: some, label });
        out.added += (r.tagged || 0) + (r.already || 0) + (r.waiting_match || 0);
        out.later += r.waiting_match || 0;
        out.refused += r.refused || 0;
        out.waiting += r.waiting || 0;
        out.unmatched += r.skipped_no_identity || 0;
      } catch (e) {
        if (e.status === 404 || e.status === 405) await oneByOne(some.map((id) => ({ track_id: id })));
        else { out.err = out.err || e; out.failed += some.length; out.stopped = !!(e.body && e.body.needs_connect); }
      }
    }
    if (!out.stopped) await oneByOne(uris.map((uri) => ({ uri })));
    if (!out.added && out.err) throw out.err;
    return out;
  };

  // One-tap Tag dialog for a single song/album/artist target or several selected songs.
  // `match` ({ label, tracks }): a target that needs a MusicBrainz match (an unmatched album) gets one where
  // its page's Match goes; `tracks()` gives (or reads) its songs' ids
  const openTagDialog = (targetOrList, title, { onChanged, onDone, onPending, match } = {}) => new Promise((resolve) => {
    if (!canTag()) { resolve(false); return; }
    const multi = Array.isArray(targetOrList);
    const items = multi ? targetOrList : null;
    const itemNoun = multi ? rowsNoun(items) : 'songs';
    const rawTarget = multi ? null : targetOrList;
    const entryTargets = !multi && rawTarget && Array.isArray(rawTarget.entries) && rawTarget.entries.length > 1 ? rawTarget.entries.map(cleanTagTarget) : rawTarget ? [cleanTagTarget(rawTarget)] : [];
    const target = entryTargets[0] || null;
    if (!multi && !target) { toast('Nothing to tag for this item'); resolve(false); return; }

    const d = document.createElement('dialog'); d.className = 'dialog tagdialog';
    d.innerHTML = `<div class="tagdlg-head"><h2>Tag ${esc(title || (multi ? countOf(items.length, itemNoun) : 'item'))}</h2><button type="button" class="icon-btn" id="tdclose" aria-label="Close">${icon('close')}</button></div>
      <div id="tdbody">${multi ? '' : '<p class="muted small"><span class="spin"></span> Loading tags…</p>'}</div>
      <div id="tdnotice">${tagNoticeHtml(false)}</div>
      <div id="tdsugg"></div>
      <form class="toolbar tagdlg-form" id="tdform"><input class="input" id="tdinput" list="tdsugglist" placeholder="New tag…" maxlength="20" autocomplete="off" enterkeyhint="done" aria-label="Add a new tag"><datalist id="tdsugglist"></datalist><button class="btn primary" type="submit" id="tdadd">${multi ? `Tag ${items.length === 1 ? itemNoun.replace(/s$/, '') : itemNoun}` : 'Add tag'}</button></form>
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
      if (onPending && saving.size) onPending(Promise.allSettled([...saving.values()].map((j) => j.p)));
      if (onDone) onDone(changed);
      resolve(changed);
    };
    transients.push(tr); pushTransient();
    $('#tdclose', d).onclick = () => finish();
    d.addEventListener('cancel', (e) => { e.preventDefault(); finish(); });

    let applied = null; let sugg = null; let hsState = null; let blocked = false; let partialErr = null; let dlgGen = 0; let sugGen = 0;
    const tagBuckets = new Map();
    const saving = new Map();
    const suggLabelsOf = (s) => (s ? [
      ...(Array.isArray(s.ranked) ? s.ranked : []),
      ...(s.mine || []),
      ...(s.following || []),
      ...(s.network || []),
      ...(s.suggested || []),
      ...(s.genres || []),
    ].map((x) => x && x.label).filter(Boolean) : []);
    const fillDatalist = () => {
      if (closed) return;
      const dl = $('#tdsugglist', d);
      if (!dl) return;
      const ownLabels = (applied || []).filter((t) => !tagAdding(t)).map((t) => t.label);
      const hereLabels = [...(applied || []).map((t) => t.label), ...suggLabelsOf(sugg)];
      dl.innerHTML = tagDatalistHtml(hereLabels, ownLabels);
    };
    // What a change came to: in the dialog, or as a toast once it is closed (nothing is lost unsaid)
    const say = (text, bad = false) => {
      const msg = $('#tdmsg', d);
      if (!closed && msg) {
        msg.className = bad ? 'small warn-text' : 'muted small';
        msg.setAttribute('role', bad ? 'alert' : 'status');
        msg.textContent = text;
      } else if (text) {
        toast(text, bad ? 'error' : undefined);
      }
    };
    const landed = () => {
      changed = true; invalidateTagCaches();
      if (onChanged) onChanged();
      if (closed && onDone) onDone(true);
    };
    const bindRetry = (btn) => {
      if (!btn) return;
      btn.onclick = () => {
        const had = document.activeElement === btn;
        const wa = had ? watchAct(true, btn) : null;
        $('#tdbody', d).innerHTML = '<p class="muted small"><span class="spin"></span> Loading tags…</p>';
        if (!sugg) loadSugg();
        loadDlg().then(() => {
          if (closed || (wa && wa.acted())) return;
          if (had && lostFocus()) {
            const to = $('#tdretry', d) || $('[data-tdrm]:not(:disabled)', d) || $('[data-tsugg]', d) || (keyedLast && !blocked ? $('#tdinput', d) : null) || $('#tdclose', d);
            if (to) to.focus({ preventScroll: true });
          }
        }).finally(() => { if (wa) wa.stop(); });
      };
    };
    const paint = (refocus = null) => {
      if (closed) return;
      const curAct = document.activeElement;
      const had = refocus !== null || d.contains(curAct);
      const keepSugg = refocus === null ? curAct?.dataset?.tsugg || null : null;
      const keepSel = refocus !== null ? null
        : curAct?.dataset?.tdrm ? `[data-tdrm="${CSS.escape(curAct.dataset.tdrm)}"]`
          : curAct?.dataset?.tdopen ? `[data-tdopen="${CSS.escape(curAct.dataset.tdopen)}"]`
            : curAct?.hasAttribute?.('data-tdconnect') ? '[data-tdconnect]'
              : curAct?.hasAttribute?.('data-tdmatch') ? '[data-tdmatch]'
                : null;
      if (applied && !multi) applied = withTagAdds(target, applied);
      if (applied) sugg = newTagsOnly(sugg, applied.filter((t) => !tagAdding(t)).map((t) => t.label));
      const suggHtml = blocked ? '' : tagSuggestionsHtml(sugg);
      $('#tdnotice', d).innerHTML = tagNoticeHtml(!!suggHtml);
      if (!multi && applied) {
        const body = $('#tdbody', d);
        const hsNote = hsState && (!hsState.connected || hsState.lost)
          ? `<p class="muted small warn-text">${hsState.lost ? 'Approve this node again in Ring to save your tags.' : 'Connect your homeserver to keep your own tags.'} <button type="button" class="btn sm ghost lineact" data-tdconnect>${hsState.lost ? 'Approve again' : 'Connect'}</button></p>`
          : '';
        const partialNote = partialErr
          ? `<div class="notice warn retry" role="alert"><p class="small">${esc(partialErr)}</p><button type="button" class="btn sm again" id="tdretry">Try again</button></div>`
          : '';
        body.innerHTML = hsNote + partialNote + (applied.length
          ? `<div class="chips" role="list" aria-label="Current tags">${applied.map((t) => tagChip(t.label, { own: true, del: tagAdding(t) ? null : partialErr ? `data-tdrm="${esc(t.label)}" disabled title="Load all entries before removing tags"` : `data-tdrm="${esc(t.label)}"`, title: `Open #${t.label}`, attrs: `data-td${tagAdding(t) ? 'adding' : 'open'}="${esc(t.label)}"` })).join('')}</div>`
          : `<p class="muted small">${blocked ? 'This needs a MusicBrainz match before it can be tagged.' : suggHtml ? 'No tags on this yet. Pick one below or type your own.' : 'No tags on this yet.'}${blocked && match ? ` <button type="button" class="btn sm lineact" data-tdmatch>${esc(match.label)}</button>` : ''}</p>`);
        $('#tdform', d).hidden = blocked;
        // (the way on from "needs a match": not a dead end)
        const dm = $('[data-tdmatch]', body);
        // (busy while its songs are read; a dialog closed meanwhile goes nowhere)
        if (dm) dm.onclick = (e) => busy(dm, async () => {
          const ids = ((await match.tracks()) || []).filter((x) => x != null);
          if (closed) return;
          if (!ids.length) { say('None of its songs is in the library now.', true); return; }
          finish(); setView('identify', { tracks: ids.slice(0, 500) });
        }, e);
        bindRetry($('#tdretry', body));
        const dc = $('[data-tdconnect]', body);
        if (dc) dc.onclick = async () => { if (await homeserverDialog(!!(hsState && hsState.lost))) loadDlg(); };
        $$('[data-tdopen], [data-tdadding]', body).forEach((b) => b.onclick = () => { const lbl = b.dataset.tdopen || b.dataset.tdadding; finish(); setView('tag', lbl); });
        $$('[data-tdrm]', body).forEach((b) => {
          b.onclick = (e) => {
            if (partialErr || b.disabled) return;
            // (busy() in 01-toast-busy-api.js sets aria-disabled/aria-busy during the request)
            const lbl = b.dataset.tdrm;
            const sel = `[data-tdrm="${CSS.escape(lbl)}"]`;
            return trackBusyJob(saving, sel, sel, e, async () => {
              say('');
              const rmBtns = $$('[data-tdrm]', body);
              const idx = rmBtns.indexOf(b);
              const nextFocus = rmBtns[idx + 1]?.dataset?.tdrm || rmBtns[idx - 1]?.dataset?.tdrm || '';
              try {
                const holders = (tagBuckets.get(lbl) || entryTargets).map(cleanTagTarget);
                if (holders.length <= 1) {
                  await api('DELETE', `/tags?${tagTargetQs({ ...(holders[0] || target), label: lbl })}`);
                  dlgGen++; // (a read from before this has the tag still)
                  tagBuckets.delete(lbl);
                  applied = applied.filter((t) => t.label !== lbl);
                  if (closed) say(`Removed #${lbl}`);
                  const stillOn = document.activeElement === b || (!b.isConnected && document.activeElement?.dataset?.tdrm === lbl);
                  landed();
                  paint(stillOn || !d.contains(document.activeElement) ? nextFocus : null);
                  loadSugg();
                } else {
                  let ok = 0; let failed = 0; let firstErr = null; const left = [];
                  for (const h of holders) {
                    try {
                      await api('DELETE', `/tags?${tagTargetQs({ ...h, label: lbl })}`);
                      ok++;
                    } catch (er) {
                      failed++; left.push(h); if (!firstErr) firstErr = er;
                    }
                  }
                  if (failed === 0) {
                    dlgGen++;
                    tagBuckets.delete(lbl);
                    applied = applied.filter((t) => t.label !== lbl);
                    if (closed) say(`Removed #${lbl}`);
                    const stillOn = document.activeElement === b || (!b.isConnected && document.activeElement?.dataset?.tdrm === lbl);
                    landed();
                    paint(stillOn || !d.contains(document.activeElement) ? nextFocus : null);
                    loadSugg();
                  } else if (ok > 0) {
                    dlgGen++;
                    tagBuckets.set(lbl, left);
                    say(`Removed #${lbl} from ${ok} of ${holders.length} entries (${failed} failed${firstErr && firstErr.message ? `: ${firstErr.message}` : ''})`, true);
                    landed();
                    loadSugg();
                  } else {
                    say((firstErr && firstErr.message) || 'Could not remove tag', true);
                  }
                }
              } catch (er) {
                say(er.message, true);
              }
            });
          };
        });
      }
      const suggBox = $('#tdsugg', d);
      suggBox.innerHTML = suggHtml;
      bindTagSuggestions(suggBox, applyLabel);
      reapplyBusyJobs(d, saving);
      fillDatalist();
      if ((multi || applied) && !blocked && !tagLabels.mine) loadMineTagLabels().then(() => fillDatalist()).catch(() => {});
      const at = document.activeElement;
      if (had && (!at || at === document.body || !d.contains(at) || at === d)) {
        const pickSugg = (label) => label && ($(`[data-tsugg="${CSS.escape(label)}"]`, d) || tagSuggsOf(d, label)[0]);
        const next = (refocus && ($(`[data-tdrm="${CSS.escape(refocus)}"]`, d) || pickSugg(refocus))) || pickSugg(keepSugg) || (keepSel && $(keepSel, d));
        const to = next || $('[data-tsugg]', d) || (keyedLast && !blocked ? $('#tdinput', d) : null) || $('#tdclose', d);
        if (to) to.focus({ preventScroll: true });
      }
    };

    // The chip of a tag at the tap, before the node has it; gives back how to take it out when it is refused
    // (tags still being read show it with their answer)
    const showAdd = (label) => {
      const body = $('#tdbody', d);
      if (closed || !applied || $(`[data-tdopen="${CSS.escape(label)}"]`, body)) return () => {};
      const made = document.createElement('div'); made.innerHTML = tagChip(label, { own: true, title: `Open #${label}`, attrs: `data-tdadding="${esc(label)}"` });
      const chip = made.firstChild; chip.onclick = () => { finish(); setView('tag', label); };
      let list = $('.chips', body); const none = list ? null : $$('p.muted.small:not(.warn-text)', body).pop();
      if (!list) { list = document.createElement('div'); list.className = 'chips'; list.setAttribute('role', 'list'); list.setAttribute('aria-label', 'Current tags'); body.append(list); if (none) none.hidden = true; }
      list.append(chip);
      return () => { if (chip.isConnected) { chip.remove(); if (none) { none.hidden = false; list.remove(); } } else paint(); };
    };

    const applyLabel = (raw, from, ev) => {
      if (!multi && partialErr) {
        say('Some entries couldn\u2019t be read. Try again before changing tags.', true);
        return false;
      }
      const clean = cleanTag(raw);
      const key = clean ? `tsugg:${clean}` : (from ? `tsugg:${raw}` : null);
      const sel = clean || from ? (root) => tagSuggsOf(root, clean || raw) : null;
      if (key && saving.has(key)) {
        say(`#${clean || raw} is being saved`);
        return from ? saving.get(key).p : false;
      }
      const out = trackBusyJob(saving, key, sel, ev, async () => {
        let takeOut = () => {};
        try {
          const label = clean;
          if (!label) return false;
          if (!closed) say('');
          if (multi) {
            const res = await sendBulkOrSingle(items, label);
            if (res.added > 0) {
              markTagNoticeSeen();
              const rest = [
                res.later ? `${res.later} published once they are matched` : '',
                res.refused ? `${res.refused} refused by your homeserver` : '',
                res.waiting ? `${res.waiting} still on the way to your homeserver` : '',
                res.unmatched ? `${res.unmatched} not matched yet` : '',
                res.failed ? `${res.failed} failed: ${res.err ? res.err.message : 'try again'}` : '',
              ].filter(Boolean).join(', ');
              toast(`Tagged ${countOf(res.added, itemNoun)} #${label}${rest ? ` (${rest})` : ''}`, res.failed ? 'error' : undefined);
              landed();
              finish();
              return true;
            }
            // (one song: "Not tagged", and "needs" agrees with it)
            const none = items.length === 1 ? 'Not tagged' : `No ${itemNoun} tagged`;
            say(res.refused ? `${none}: your homeserver refused this tag.` : items.length === 1 ? `${none}: it needs a MusicBrainz match first.` : `${none} (${res.unmatched} need a MusicBrainz match first).`, true);
            return false;
          }
          const matchSugg = (x) => x === raw || (clean && cleanTag(x) === clean);
          const btnsBefore = $$('[data-tsugg]', d);
          const allBefore = btnsBefore.map((b) => b.dataset.tsugg);
          const atBefore = from ? btnsBefore.indexOf(from) : -1;
          const saved = api('PUT', '/tags', { ...target, label }); takeOut = showAdd(label);
          const r = await saved;
          // (a suggestion pressed: on to the next one, unless you have gone to something else in the dialog)
          const btnsNow = $$('[data-tsugg]', d);
          const allNow = btnsNow.map((b) => b.dataset.tsugg);
          const exactNow = raw ? allNow.indexOf(raw) : -1;
          const atNow = !from ? -1 : (from.isConnected ? btnsNow.indexOf(from) : (exactNow >= 0 ? exactNow : allNow.findIndex(matchSugg)));
          const all = atNow >= 0 ? allNow : allBefore;
          const at = atNow >= 0 ? atNow : atBefore;
          const cur = document.activeElement; const onIt = !!from && (cur === from || !d.contains(cur) || (!from.isConnected && matchSugg(cur.dataset?.tsugg)));
          dlgGen++; // (a read from before this hasn't got the tag)
          markTagNoticeSeen();
          if (applied && !applied.some((x) => cleanTag(x.label) === label)) applied.push({ label, uri: r.uri || '', pending: !!r.pending });
          if (!tagBuckets.has(label)) tagBuckets.set(label, [target]);
          sugg = newTagsOnly(sugg, [label]);
          say(`Tagged #${label}`);
          const nextSugg = at < 0 ? '' : all.slice(at + 1).concat(all.slice(0, at).reverse()).find((x) => (clean ? cleanTag(x) !== label : x !== raw)) || '';
          landed();
          paint(onIt ? nextSugg : null);
          if (!closed && (!applied || (hsState && (!hsState.connected || hsState.lost)))) loadDlg(); // (connected on the way: the note goes)
          return true;
        } catch (er) {
          takeOut();
          // Keep errors inside #tdmsg while open instead of showing a temporary floating toast over the dialog.
          say((er && er.message) || 'Could not save tag', true);
          if (!closed && !multi && er && er.body && er.body.needs_connect) loadDlg();
          return false;
        }
      });
      reapplyBusyJobs(d, saving);
      return out;
    };

    // (held down, or ending a word of an input method: Enter doesn't send)
    $('#tdinput', d).onkeydown = (e) => { if (e.key === 'Enter' && (e.repeat || e.isComposing || e.keyCode === 229)) e.preventDefault(); };
    $('#tdform', d).onsubmit = async (e) => {
      e.preventDefault();
      const inp = $('#tdinput', d); const btn = $('#tdadd', d);
      if (inp.readOnly) return;
      // (busy() in 01-toast-busy-api.js sets aria-disabled/aria-busy on btn during the request)
      const val = cleanTag(inp.value); if (!val) { say('Enter a tag', true); inp.focus(); return; }
      const was = document.activeElement === inp || document.activeElement === btn;
      inp.readOnly = true;
      try {
        if ((await applyLabel(val)) !== false) inp.value = '';
      } catch (er) {
        say(er.message, true);
      } finally {
        if (!closed) {
          inp.readOnly = false;
          const cur = document.activeElement;
          if (was && (cur === inp || cur === btn || !cur || cur === document.body || !d.contains(cur) || cur === d)) inp.focus({ preventScroll: true });
        }
      }
    };

    showFieldDialog(d, $('#tdinput', d));

    // (apart from the tags: they can take longer, and nothing waits for them)
    const loadSugg = async () => {
      const mine = ++sugGen;
      const ref = multi ? items.map(trackTagTarget).find(Boolean) : target; if (!ref) return;
      const got = await api('GET', `/tags/suggestions?${tagTargetQs(cleanTagTarget(ref))}`).catch(() => null);
      if (closed || mine !== sugGen || !got) return;
      sugg = got;
      if (!blocked) paint();
    };
    let reading = false;
    const loadDlg = async () => {
      if (multi || reading) return;
      reading = true;
      try {
        if (entryTargets.length <= 1) {
          let cur; let at;
          do { at = dlgGen; cur = await api('GET', `/tags?${tagTargetQs(target)}`); } while (!closed && at !== dlgGen); // (again when a tag was written meanwhile)
          if (closed) return;
          applied = cur.tags || [];
          tagBuckets.clear();
          for (const t of applied) tagBuckets.set(t.label, [target]);
          hsState = cur.homeserver || null;
          partialErr = null;
          // (the owner's songs wait for their match; an album, an artist and a listener's song can't)
          blocked = !!cur.needs_match && (isListener() || target.track_id == null);
          paint();
        } else {
          let resList; let at;
          do {
            at = dlgGen;
            resList = await Promise.allSettled(entryTargets.map((ref) => api('GET', `/tags?${tagTargetQs(ref)}`)));
          } while (!closed && at !== dlgGen);
          if (closed) return;
          const okRes = []; const failedRefs = []; let firstErr = null;
          resList.forEach((r, idx) => {
            if (r.status === 'fulfilled') okRes.push({ ref: entryTargets[idx], cur: r.value });
            else {
              failedRefs.push(entryTargets[idx]);
              if (!firstErr) firstErr = r.reason;
            }
          });
          if (!okRes.length && firstErr) throw firstErr;
          partialErr = failedRefs.length
            ? `Couldn\u2019t read tags for ${failedRefs.length} of ${entryTargets.length} entries${firstErr && firstErr.message ? ` (${firstErr.message})` : ''}. Try again before changing tags.`
            : null;
          const byLabel = new Map();
          tagBuckets.clear();
          let anyHs = null; let allBlocked = okRes.length > 0;
          for (const { ref, cur } of okRes) {
            if (!anyHs && cur.homeserver) anyHs = cur.homeserver;
            if (!(cur.needs_match && (isListener() || ref.track_id == null))) allBlocked = false;
            for (const t of (cur.tags || [])) {
              if (!byLabel.has(t.label)) {
                byLabel.set(t.label, { ...t });
                tagBuckets.set(t.label, [ref]);
              } else {
                const list = tagBuckets.get(t.label);
                list.push(ref);
              }
            }
          }
          applied = [...byLabel.values()];
          hsState = anyHs;
          blocked = allBlocked;
          paint();
        }
      } catch (er) {
        if (!closed && !applied) {
          const body = $('#tdbody', d);
          body.innerHTML = `<p class="muted small warn-text">${esc(er.message)} <button type="button" class="btn sm again" id="tdretry">Try again</button></p>`;
          bindRetry($('#tdretry', body));
        }
      } finally { reading = false; }
    };
    loadDlg();
    loadSugg();
    fillDatalist();
    if (multi && !tagLabels.mine) loadMineTagLabels().then(() => fillDatalist()).catch(() => {});
  });

  // "Your tags" management page (/tags): counts, filter, rename, merge, remove (owner & listener).
  let yourTagsGen = 0; let ytBusy = false; let ytPendingFocus = null; let ytTicks = null; // { gen, set }: the ticked tags, kept while the page is drawn again
  let ytSyncTimer = null; let ytSyncNav = -1; let ytSyncTries = 0; let ytSyncAuto = false; let ytTypedAt = 0;
  let ytDrawn = ''; // (the answer the page on screen was drawn from)
  const YT_SYNC_MAX = 12; // (reads in a row that brought nothing new; then Look again is there)
  const clearYtSync = () => { clearTimeout(ytSyncTimer); ytSyncTimer = null; };
  // The page's own read draws nothing while a change is on its way, a dialog is open, a word is being typed in the filter (a phone
  // keyboard's word would end), or a finger, mouse button or key is down (its click would be lost, or go to the row now in that
  // place). Down for 10 s at the most: a release this window never got doesn't hold it for good
  const ytHeld = () => { const u = uiHoldState(); return ytBusy || !!$('dialog[open]') || !!$('#filter[data-composing]:focus', main) || Date.now() - ytTypedAt < 2000 || Date.now() - u.at < (u.down ? 10000 : 300); };
  const renderYourTagsPage = async (apiFn) => {
    clearYtSync();
    const autoSync = ytSyncAuto; ytSyncAuto = false;
    if (ytSyncNav !== navGen) { ytSyncNav = navGen; ytTypedAt = 0; }
    if (!autoSync) ytSyncTries = 0; // (opened, a press, a change made here: it starts counting anew)
    const nav = navGen;
    const mine = ++yourTagsGen;
    const live = () => state.view === 'tags' && mine === yourTagsGen;
    const again = redrawing('tags');
    const pendingFocus = ytPendingFocus && ytPendingFocus.gen === navGen ? ytPendingFocus.focus : null;
    ytPendingFocus = null;
    const hadFocus = main.contains(document.activeElement) && document.activeElement !== main;
    const actSelf = pendingFocus && (pendingFocus[0] === 'syncretry' || pendingFocus[0] === 'again') ? '#ytsyncretry, #ytagain' : null;
    const act = watchAct(!!pendingFocus || hadFocus, actSelf);
    if (!again) loading();
    const hsNoteOf = (hs) => {
      if (phoneMode()) {
        const serr = state.info && state.info.sync_error;
        return serr ? `<p class="muted small" id="hsnote" role="alert">Sync paused: ${esc(serr)} <button type="button" class="btn sm again" id="ytsyncretry">Try again</button></p>` : '';
      }
      if (!hs) return '';
      if (!hs.connected) return '<div class="notice" id="hsnote"><p>Your tags live on your own homeserver. Connect it once to keep your tags synced.</p><button class="btn primary" data-hsconnect>Connect your homeserver</button></div>';
      if (hs.lost) return '<div class="notice warn" role="alert" id="hsnote"><p>Your homeserver no longer lets this node in. Reconnect to edit your tags.</p><button class="btn" data-hsconnect>Approve again</button></div>';
      const bits = [hs.stale ? 'Not every tag has been read from your homeserver yet, so some may be missing here.' : '', hs.pending ? `${countOf(hs.pending, 'changes')} still on the way to your homeserver.` : ''].filter(Boolean);
      if (bits.length) return `<p class="muted small" id="hsnote" role="status">${bits.join(' ')} <button type="button" class="btn sm ghost lineact" id="ytagain">Look again</button></p>`;
      return '';
    };

    const syncWait = () => (phoneMode() && state.info && state.info.sync_error ? (ytSyncTries >= YT_SYNC_MAX ? 15000 : 2000) : 3000);
    const scheduleYtSync = (ms = syncWait()) => {
      clearYtSync();
      if (!live() || nav !== navGen || (ytSyncTries >= YT_SYNC_MAX && !(phoneMode() && state.info && state.info.sync_error))) return;
      const sig = navCtl ? navCtl.signal : null;
      ytSyncTimer = setTimeout(() => {
        ytSyncTimer = null;
        if (!live() || nav !== navGen || signedOut() || accountForgotten) return;
        if (document.visibilityState === 'hidden') {
          document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && live() && nav === navGen) scheduleYtSync(300);
          }, { once: true, ...(sig ? { signal: sig } : {}) });
          return;
        }
        if (ytHeld()) { scheduleYtSync(1000); return; }
        ytSyncTries++; ytSyncAuto = true; render(); ytSyncAuto = false;
      }, ms);
    };

    const backTo = phoneMode() || !offers('genres') ? ['playlists', 'Collections'] : ['genres', 'Genres'];
    let data;
    try {
      const [tagData] = await Promise.all([
        apiFn('GET', '/tags?include_pending=1'),
        phoneMode() ? apiFn('GET', '/info').then((i) => (state.info = i)).catch(() => null) : Promise.resolve(null),
      ]);
      data = tagData;
    } catch (e) {
      act.stop();
      if (!live()) return;
      if (autoSync && again && $('#yourtags', main)) { scheduleYtSync(); return; } // (keep list shown and retry when a background sync poll fails)
      main.innerHTML = backBtn(backTo[0], backTo[1]) + pageHead('Your tags') + failedHtml(e);
      $('[data-back]', main).onclick = () => goBack(backTo[0]);
      const rb = (hadFocus || pendingFocus) && !act.acted() && lostFocus() && $('[data-failed] [data-retry]', main); if (rb) rb.focus({ preventScroll: true });
      return;
    }
    if (!live()) { act.stop(); return; }
    const answer = JSON.stringify({ data, syncErr: phoneMode() ? ((state.info && state.info.sync_error) || '') : '' });
    if (autoSync && again && $('#yourtags', main)) {
      // (nothing new: the page stays as it is, with what is pressed or read on it)
      if (answer === ytDrawn) { act.stop(); scheduleYtSync(); return; }
      ytSyncTries = 0;
      if (ytHeld()) { act.stop(); scheduleYtSync(1000); return; } // (read again once it is free)
    }
    ytDrawn = answer;
    // (read now, not before the answer: what you typed or moved to meanwhile stays)
    const keep = again ? keepPlace(main) : null;
    const prevFilterEl = again ? $('#filter', main) : null;
    const prevFilter = prevFilterEl ? prevFilterEl.value : '';
    const prevAct = again && main.contains(document.activeElement) ? document.activeElement : null;
    const prevFilterSel = prevFilterEl && prevAct === prevFilterEl ? { s: prevFilterEl.selectionStart, e: prevFilterEl.selectionEnd, dir: prevFilterEl.selectionDirection || 'none' } : null;
    const prevFocusKey = prevAct?.dataset?.ytrename ? ['rename', prevAct.dataset.ytrename]
      : prevAct?.dataset?.ytdel ? ['del', prevAct.dataset.ytdel]
        : prevAct?.dataset?.ytpick ? ['pick', prevAct.dataset.ytpick]
          : prevAct?.dataset?.ytopen ? ['open', prevAct.dataset.ytopen]
            : prevAct?.id === 'filter' ? ['filter', '']
              : prevAct?.id === 'ytagain' ? ['again', '']
                : prevAct?.id === 'ytsyncretry' ? ['syncretry', '']
                  : prevAct?.id === 'ytmerge' ? ['merge', '']
                  : prevAct?.matches?.('[data-back]') ? ['back', '']
                    : prevAct?.matches?.('[data-hsconnect]') ? ['hsconnect', '']
                      : prevAct?.matches?.('#yourtags .empty > .btn') ? ['emptyBtn', '']
                        : prevAct?.matches?.('.page-head h2[data-navfocus]') ? ['head', ''] : null;

    const byLabel = new Map();
    for (const row of (data.tags || [])) {
      const cur = byLabel.get(row.label) || { label: row.label, count: 0, pending: 0, removable: 0, keptUris: new Set(), editable: 0, readOnlyCount: 0 };
      cur.count++;
      if (row.pending) cur.pending++;
      if (row.stays) cur.keptUris.add(row.uri);
      else cur.removable++;
      if (row.read_only) cur.readOnlyCount++;
      else cur.editable++;
      byLabel.set(row.label, cur);
    }
    const entries = [...byLabel.values()]
      .map((e) => ({ ...e, kept: e.keptUris.size, readOnly: e.editable === 0 && e.readOnlyCount > 0 }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    const editable = new Set(entries.filter((e) => !e.readOnly).map((e) => e.label));
    const selected = new Set(ytTicks && ytTicks.gen === navGen ? [...ytTicks.set].filter((l) => editable.has(l)) : []); ytTicks = { gen: navGen, set: selected };
    const oneAtATime = () => { if (ytBusy) toast('The last change is still being saved'); return ytBusy; };
    // (a change's end reads the tags again whichever draw it began in: the page may have been drawn, or left and opened, since)
    const here = () => state.view === 'tags';
    // (Rename, Merge and Remove: the focus comes back to what the press was on, unless you went on
    // elsewhere meanwhile; what is done in the dialog belongs to the press)
    const ytPress = (btn) => {
      const had = document.activeElement === btn; const gen = navGen; const act = watchAct(had, 'dialog');
      const mine = () => had && !act.acted() && gen === navGen && here();
      return {
        gen, mine, stop: act.stop, restore: () => { if (mine() && lostFocus() && btn.isConnected && !btn.disabled) btn.focus({ preventScroll: true }); },
        // (refused, or no answer: some of it may be done, so the tags are read again; the ticks and the focus stay)
        failed: (er, focus) => { toast(er.message, 'error'); invalidateTagCaches(); if (mine()) ytPendingFocus = { gen, focus }; if (here()) render(); },
      };
    };
    const partial = !!(data.homeserver && data.homeserver.stale);
    const most = 20; // (the node merges up to this many at once)
    const mergeBtn = () => {
      const m = $('#ytmerge', main);
      if (!m) return;
      m.disabled = selected.size < 2 || selected.size > most;
      m.textContent = selected.size > most ? `Merge up to ${most} tags` : selected.size >= 2 ? `Merge ${selected.size} tags…` : 'Merge…';
      m.title = selected.size < 2 ? 'Select at least 2 tags to merge' : selected.size > most ? `Select at most ${most} tags to merge` : '';
    };
    // What a rename or merge came to: how many items, what is still on its way, what was refused
    const saidEdit = (what, rep) => {
      const kept = rep.kept || 0; const n = (rep.updated || 0) - kept;
      toast(`${what} (${countOf(n, 'items')})${rep.waiting ? ' · the rest goes to your homeserver as soon as it answers' : ''}${kept ? ` · ${countOf(kept, 'items')} keep the old tag: your homeserver refused the new one` : ''}`, kept ? 'error' : undefined);
    };

    const requireTagPick = (baseText) => ({ text, focusField, setText }) => {
      if (!cleanTag(text)) { setText(`Enter a tag. ${baseText}`, true); focusField(); return false; }
    };
    const hsDisconnected = !phoneMode() && !!(data.homeserver && !data.homeserver.connected);
    const drawList = () => {
      const q = ($('#filter', main)?.value || '').trim().toLowerCase().replace(/^#+/, '');
      const shown = q ? entries.filter((x) => x.label.includes(q)) : entries;
      const list = $('#yourtags', main); if (!list) return;
      const hideEmpty = hsDisconnected && !entries.length;
      list.hidden = hideEmpty;
      if (!shown.length) {
        list.innerHTML = entries.length
          ? '<p class="muted small" role="status">No matching tags.</p>'
          : hideEmpty
            ? ''
            : emptyState('tag', 'No tags yet', 'Use ⋯ › Tag… on a song, album or artist, or + Tag… on a collection page.', favWayOn(), true);
      } else {
        list.innerHTML = shown.map((t) => `<div class="list-row yourtag-row" data-ytrow="${esc(t.label)}">
          ${t.readOnly ? '<span class="yourtag-sel" aria-hidden="true"></span>' : `<label class="yourtag-sel"><input type="checkbox" data-ytpick="${esc(t.label)}" ${selected.has(t.label) ? 'checked' : ''} aria-label="Select #${esc(t.label)}"></label>`}
          <button type="button" class="lnk yourtag-open grow" data-ytopen="${esc(t.label)}" title="Open #${esc(t.label)}"><span class="name">#${esc(t.label)}</span><span class="sub">${countOf(t.count, 'items')}${t.pending ? ` · ${t.pending} waiting for match` : ''}${t.readOnly ? ' · Older format (remove on a node or pubky.app)' : ''}</span></button>
          ${t.readOnly ? '' : `<div class="row-actions yourtag-acts"><button type="button" class="btn sm ghost" data-ytrename="${esc(t.label)}">Rename</button><button type="button" class="btn sm ghost danger-text" data-ytdel="${esc(t.label)}">Remove</button></div>`}
        </div>`).join('');
      }
      mergeBtn();
      const c = $('.page-head .count', main);
      if (c) c.dataset.filtered = q ? `${fmtCount(shown.length)} shown` : '';

      $$('[data-ytpick]', list).forEach((cb) => {
        cb.onchange = () => {
          if (cb.checked) selected.add(cb.dataset.ytpick); else selected.delete(cb.dataset.ytpick);
          mergeBtn();
        };
      });
      $$('[data-ytopen]', list).forEach((b) => b.onclick = () => setView('tag', b.dataset.ytopen));
      $$('[data-ytrename]', list).forEach((b) => b.onclick = async () => {
        if (oneAtATime()) return;
        const from = b.dataset.ytrename;
        const tr = ytPress(b);
        const item = entries.find((x) => x.label === from);
        const keptNote = item && item.kept > 0 ? ` (${countOf(item.kept, 'items')} on posts not in your collections stay unchanged.)` : '';
        try {
          const text = `All items with this tag get the new tag before the old tag is removed.${keptNote}`;
          const r = await choiceDialog({
            title: `Rename #${from}`,
            text,
            field: { label: 'New tag name', value: from, required: true },
            choices: [{ label: 'Rename', value: true, primary: true }],
            onPick: requireTagPick(text),
          });
          const to = r && r.text ? cleanTag(r.text) : '';
          if (!r || !to || to === from) { tr.restore(); return; }
          // A tag you have already: the two become one, and which items had which can't be told after
          const there = entries.find((x) => x.label === to);
          if (there && !await choiceDialog({
            title: `Merge #${from} into #${to}?`,
            text: `You already use #${to} on ${countOf(there.count, 'items')}. The two become one tag, and this can’t be undone.${keptNote}`,
            choices: [{ label: 'Merge', value: true, primary: true }],
          })) { tr.restore(); return; }
          ytBusy = true;
          try {
            const rep = await apiFn('POST', '/tags/rename', { from, to });
            saidEdit(there ? `Merged #${from} into #${rep.to}` : `Renamed #${from} to #${rep.to}`, rep);
            if (tr.mine()) ytPendingFocus = { gen: tr.gen, focus: ['rename', rep.to || to] };
            invalidateTagCaches();
            if (here()) render();
          } catch (er) {
            tr.failed(er, ['rename', from]);
          } finally { ytBusy = false; }
        } finally { tr.stop(); }
      });
      $$('[data-ytdel]', list).forEach((b) => b.onclick = async () => {
        if (oneAtATime()) return;
        const lbl = b.dataset.ytdel;
        const item = entries.find((x) => x.label === lbl);
        const visLabels = $$('[data-ytdel]', list).map((x) => x.dataset.ytdel);
        const idx = visLabels.indexOf(lbl);
        const nextDel = (idx >= 0 && (visLabels[idx + 1] || visLabels[idx - 1])) || '';
        const tr = ytPress(b);
        const rmCount = item ? item.removable : 0;
        const keptCount = item ? item.kept : 0;
        try {
          if (item && rmCount === 0 && keptCount > 0 && !partial) {
            await choiceDialog({
              title: `#${lbl}`,
              text: `Every item with #${lbl} (${countOf(keptCount, 'items')}) is a post that isn’t in your collections, so removing it everywhere won’t change anything. Open that post to remove the tag there.`,
              choices: [],
              closeLabel: 'OK',
            });
            tr.restore();
            return;
          }
          const ok = await choiceDialog({
            title: `Remove #${lbl}?`,
            text: keptCount > 0
              ? (partial
                ? `Deletes the public tag #${lbl} from your tagged items; ${countOf(keptCount, 'items')} on posts not in your collections stay.`
                : `Deletes the public tag #${lbl} from ${countOf(rmCount, 'items')}; ${countOf(keptCount, 'items')} on posts not in your collections stay.`)
              : (partial
                ? `Deletes the public tag #${lbl} from your tagged items (posts not in your collections aren’t changed).`
                : `Deletes the public tag #${lbl} from ${countOf(item ? rmCount : 1, 'items')} (posts not in your collections aren’t changed).`),
            choices: [{ label: 'Remove', value: true, primary: true, danger: true }],
          });
          if (!ok) { tr.restore(); return; }
          ytBusy = true;
          try {
            const rep = await apiFn('DELETE', `/tags?label=${encodeURIComponent(lbl)}`);
            const rm = rep && rep.removed != null ? rep.removed : null;
            const kept = (rep && rep.kept) || 0;
            if (kept > 0 && rm === 0) toast(`Left #${lbl} on ${countOf(kept, 'items')} (posts not in your collections aren’t changed)`, 'error');
            else if (kept > 0) toast(`Removed #${lbl} (${countOf(rm || 0, 'items')}) · ${countOf(kept, 'items')} left (posts not in your collections)`);
            else if (rm != null) toast(`Removed #${lbl} (${countOf(rm, 'items')})`);
            else toast(`Removed #${lbl}`);
            if (tr.mine()) ytPendingFocus = { gen: tr.gen, focus: nextDel ? ['del', nextDel] : ['empty', ''] };
            invalidateTagCaches();
            if (here()) render();
          } catch (er) {
            tr.failed(er, ['del', lbl]);
          } finally { ytBusy = false; }
        } finally { tr.stop(); }
      });
    };

    const editableCount = entries.filter((x) => !x.readOnly).length;
    const controls = `${entries.length > 6 ? filterBox('Filter your tags') : ''}${editableCount >= 2 ? '<button type="button" class="btn sm" id="ytmerge" disabled>Merge…</button>' : ''}`;
    main.innerHTML = backBtn(backTo[0], backTo[1]) + pageHead('Your tags', entries.length, controls) + hsNoteOf(data.homeserver) + '<div class="list" id="yourtags"></div>';
    $('[data-back]', main).onclick = () => goBack(backTo[0]);
    const hc = $('[data-hsconnect]', main);
    if (hc) hc.onclick = async () => { if (await homeserverDialog(!!(data.homeserver && data.homeserver.lost))) render(); };
    const noRepeat = (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault(); };
    const ya = $('#ytagain', main);
    if (ya) {
      ya.onkeydown = noRepeat;
      ya.onclick = () => {
        if (document.activeElement === ya) ytPendingFocus = { gen: navGen, focus: ['again', ''] };
        return render();
      };
    }
    const sr = $('#ytsyncretry', main);
    if (sr) {
      sr.onkeydown = noRepeat;
      sr.onclick = async () => {
        clearYtSync();
        yourTagsGen++;
        const had = document.activeElement === sr;
        const pressGen = navGen;
        const pressAct = watchAct(had, sr);
        try {
          await inAMinute('Pubky sync', 'POST', '/pubky/sync'); // (an answer that never comes would keep the button busy and the page's own checks off)
        } catch (er) {
          if (here() && navGen === pressGen) toast(er.message, 'error'); // (another page by now: this one says it when it is opened again)
        }
        const stillHere = here() && navGen === pressGen;
        if (stillHere && had && !pressAct.acted()) ytPendingFocus = { gen: pressGen, focus: ['syncretry', ''] };
        pressAct.stop();
        if (stillHere) await render();
      };
    }
    const f = $('#filter', main);
    if (f) {
      if (prevFilter) f.value = prevFilter;
      f.addEventListener('compositionstart', () => { f.dataset.composing = ''; });
      f.addEventListener('compositionend', () => { delete f.dataset.composing; });
      f.oninput = () => { ytTypedAt = Date.now(); drawList(); };
      clearOnEsc(f, drawList);
    }
    const mb = $('#ytmerge', main);
    if (mb) {
      mb.onclick = async () => {
        if (oneAtATime()) return;
        const sources = [...selected];
        if (sources.length < 2 || sources.length > most) return;
        const tr = ytPress(mb);
        const keptTotal = sources.reduce((sum, s) => sum + ((entries.find((x) => x.label === s)?.kept) || 0), 0);
        const keptNote = keptTotal > 0 ? ` Posts not in your collections stay unchanged (${countOf(keptTotal, 'items')}).` : '';
        try {
          const text = `Combining ${sources.map((s) => `#${s}`).join(', ')}. Every item gets the tag you keep before the others are removed. This can’t be undone.${keptNote}`;
          const r = await choiceDialog({
            title: `Merge ${sources.length} tags`,
            text,
            field: { label: 'Keep or enter target tag name', value: sources[0], required: true },
            choices: [{ label: 'Merge tags', value: true, primary: true }],
            onPick: requireTagPick(text),
          });
          const to = r ? cleanTag(r.text) : '';
          if (!r || !to) { tr.restore(); return; }
          ytBusy = true;
          try {
            const rep = await apiFn('POST', '/tags/merge', { sources, to });
            saidEdit(`Merged into #${rep.to}`, rep);
            selected.clear(); if (ytTicks && ytTicks.gen === tr.gen) ytTicks.set.clear(); // (drawn again meanwhile: its own ticks)
            if (tr.mine()) ytPendingFocus = { gen: tr.gen, focus: ['rename', rep.to || to] };
            invalidateTagCaches();
            if (here()) render();
          } catch (er) {
            tr.failed(er, ['merge', '']);
          } finally { ytBusy = false; }
        } finally { tr.stop(); }
      };
    }
    drawList();
    if (keep) keep();
    const fKey = (!act.acted() && pendingFocus) || prevFocusKey;
    act.stop();
    if (fKey && lostFocus()) {
      const [kind, k] = fKey;
      const escK = k ? CSS.escape(k) : '';
      const filterFallback = () => (f && entries.length && !$('#yourtags [data-ytrename]', main) ? f : null);
      const to = kind === 'filter' ? $('#filter', main)
        : kind === 'again' ? ($('#ytagain', main) || $('[data-ytrename]', main))
          : kind === 'syncretry' ? ($('#ytsyncretry', main) || $('#ytagain', main) || $('[data-ytrename]', main) || $('[data-ytopen]', main))
            : kind === 'merge' ? $('#ytmerge', main)
            : kind === 'back' ? $('[data-back]', main)
              : kind === 'hsconnect' ? $('[data-hsconnect]', main)
                : kind === 'rename' ? $(`[data-ytrename="${escK}"]`, main) || $('[data-ytrename]', main) || filterFallback()
                  : kind === 'del' ? $(`[data-ytdel="${escK}"]`, main) || $('[data-ytdel]', main) || filterFallback()
                    : kind === 'pick' ? $(`[data-ytpick="${escK}"]`, main) || $('[data-ytpick]', main)
                      : kind === 'open' ? $(`[data-ytopen="${escK}"]`, main) || $('[data-ytopen]', main)
                        : kind === 'empty' ? (filterFallback() || $('[data-ytdel]', main))
                        : kind === 'emptyBtn' ? $('#yourtags .empty > .btn', main)
                        : null;
      if (to && !to.disabled) {
        to.focus({ preventScroll: true });
        if (to === f && prevFilterSel) { try { to.setSelectionRange(prevFilterSel.s, prevFilterSel.e, prevFilterSel.dir); } catch { /* no caret */ } }
      } else focusPage($('.page-head h2', main));
    }
    state.drawnPage = 'tags';
    const hs = data.homeserver;
    if ((hs && hs.connected && !hs.lost && (hs.stale || hs.pending)) || (phoneMode() && state.info && state.info.sync_error)) scheduleYtSync();
  };
