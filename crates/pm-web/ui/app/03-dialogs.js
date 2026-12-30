  // Wrapped phone dialog actions can move below the scrollport on resize or text reflow.
  // Reveal only the already-focused action; ordinary redraws and manual scrolling stay put.
  let dialogActionFrame = 0, dialogActionObserver = null;
  const revealDialogAction = () => {
    if (dialogActionFrame) return;
    dialogActionFrame = requestAnimationFrame(() => {
      dialogActionFrame = 0;
      const action = document.activeElement;
      if (shellMode() !== 'phone' || !action?.matches('dialog[open] .dialog-actions .btn')) return;
      const dialog = action.closest('dialog'), b = action.getBoundingClientRect(), d = dialog.getBoundingClientRect();
      // The opening animation scales the dialog; rects use that scale, scroll offsets do not.
      const scale = d.height / dialog.offsetHeight;
      // Include the four pixels occupied by the keyboard focus outline, rounding outwards.
      const top = Math.max(0, d.top + dialog.clientTop * scale) + 4 * scale;
      const bottom = Math.min(innerHeight, d.bottom - dialog.clientTop * scale) - 4 * scale;
      const delta = b.bottom > bottom ? b.bottom - bottom : b.top < top ? b.top - top : 0;
      if (delta) dialog.scrollBy({ top: delta > 0 ? Math.ceil(delta / scale) : Math.floor(delta / scale), behavior: 'instant' });
    });
  };
  window.addEventListener('resize', revealDialogAction);
  document.addEventListener('focusout', () => { if (dialogActionObserver) dialogActionObserver.disconnect(); });
  document.addEventListener('focusin', (e) => {
    if (dialogActionObserver) dialogActionObserver.disconnect();
    if (!window.ResizeObserver || !e.target.matches('dialog[open] .dialog-actions .btn')) return;
    const dialog = e.target.closest('dialog'), footer = e.target.closest('.dialog-actions');
    const size = () => `${dialog.clientWidth}:${dialog.clientHeight}:${footer.offsetWidth}:${footer.offsetHeight}`;
    let previous = size();
    dialogActionObserver = new ResizeObserver(() => {
      const next = size();
      if (next !== previous) { previous = next; revealDialogAction(); }
    });
    dialogActionObserver.observe(dialog); dialogActionObserver.observe(footer);
  });
  // (a key held down presses a dialog's button or link once, not again after each error)
  const heldKey = (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target.closest('button, a[href]')) e.preventDefault(); };
  // Opens a dialog that has text fields, with its first focus. On a phone the heading takes it,
  // not `field`: a phone browser would raise its keyboard over the dialog, and the Android app's
  // WebView shows the field focused with no keyboard (as Search did). A tap on a field opens the
  // keyboard. Keys pressed on that heading stay in the dialog (Space, the arrows and N don't reach
  // the app's shortcuts behind it); a character typed or pasted there goes to `field`. Desktop and tablet
  // focus `field`. (The heading is focusable before showModal, so the field never has the focus.)
  const showFieldDialog = (d, field, { described = false, submit = null, select = false } = {}) => {
    const h = shellMode() === 'phone' && $('h2', d);
    if (h) {
      h.tabIndex = -1;
      let spaceFromHeading = false;
      h.onkeydown = (e) => {
        e.stopPropagation();
        if (select && e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          if (e.repeat) return;
          spaceFromHeading = true; field.focus(); field.select();
          return;
        }
        if ((e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v')) { field.focus(); if (select) field.select(); }
      };
      if (select) {
        field.addEventListener('keydown', (e) => {
          if (spaceFromHeading && e.key === ' ' && e.repeat) { e.preventDefault(); return; }
          spaceFromHeading = false;
        });
        field.addEventListener('keyup', (e) => { if (e.key === ' ') spaceFromHeading = false; });
        field.addEventListener('blur', () => { spaceFromHeading = false; });
      }
    }
    d.addEventListener('keydown', heldKey);
    if (submit) $$('input:not([type="hidden"])', d).forEach((inp) => { inp.onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && !e.repeat) { e.preventDefault(); submit(); } }; });
    nameDialog(d, described); if (d.showModal) d.showModal(); else d.setAttribute('open', '');
    (h || field).focus(); if (select && !h) field.select();
  };
  // Keep a field/action dialog open while validating or saving so errors and empty submits preserve typed text.
  const holdDialog = (d, btn, fields, fn, onError) => {
    const busyBtns = $$('button:not([data-close]):not([data-ci="-1"]):not([data-wdclose])', d);
    fields.forEach((f) => { f.readOnly = true; });
    busyBtns.forEach((b) => { if (b !== btn) b.setAttribute('aria-disabled', 'true'); });
    return Promise.resolve().then(fn).then(
      (ok) => ok !== false,
      (e) => {
        toast((e && e.message) || 'That didn’t work; try again.', 'error'); // (also after Cancel)
        if (d.isConnected && onError) onError();
        return false;
      }
    ).finally(() => {
      if (!d.isConnected) return;
      fields.forEach((f) => { f.readOnly = false; });
      busyBtns.forEach((b) => { if (b !== btn) b.removeAttribute('aria-disabled'); });
    });
  };
  // Edit a song’s info (title, artist, album) on the node; the file is not touched. Named "song info",
  // not "tags": a song’s ⋯ also has Tag… (public Pubky tags), and two "tag" items there read as one job
  // `e`: GET /library/tracks/{id}/edit: the song's edit (in the fields) and what the file says
  // (shown as each field's placeholder); an empty field is the file's value
  const editTagsDialog = (e, onPick) => new Promise((resolve) => {
    const d = document.createElement('dialog'); d.className = 'dialog';
    const f = e.file || {}; const ed = e.edit || {};
    const field = (k, label) => `<label class="field"><span>${label}</span><input class="input" data-k="${k}" value="${esc(ed[k] || '')}" placeholder="${esc(f[k] || '')}"></label>`;
    d.innerHTML = `<h2>Edit song info</h2><p class="muted small">Kept on this node; the file stays as it is. An empty field shows what the file says.</p>
      ${field('title', 'Title')}${field('artist', 'Artist')}${field('album', 'Album')}${field('album_artist', 'Album artist')}
      <div class="dialog-actions"><button class="btn ghost" data-undo>Back to the file’s info</button><button class="btn ghost" data-close>Cancel</button><button class="btn primary" data-save>Save</button></div>`;
    document.body.appendChild(d);
    const tr = { open: () => d.open, close: (fromBack) => done(null, fromBack) };
    const done = (v, fromBack) => { const k = transients.indexOf(tr); if (k >= 0) transients.splice(k, 1); if (d.open) { if (d.close) d.close(); else d.removeAttribute('open'); } d.remove(); if (fromBack !== true) popTransient(); resolve(v); };
    transients.push(tr); pushTransient();
    let saving = false;
    const fields = $$('[data-k]', d);
    const pick = async (b, v) => {
      if (!onPick) return done(v);
      if (saving) return;
      saving = true;
      const ok = await holdDialog(d, b, fields, () => onPick(v), () => { if (lostFocus()) (fields[0] || b).focus({ preventScroll: true }); });
      saving = false;
      if (ok && d.isConnected) done(v);
    };
    $('[data-close]', d).onclick = () => done(null);
    $('[data-undo]', d).onclick = (ev) => pick(ev.currentTarget, { undo: true });
    $('[data-save]', d).onclick = (ev) => pick(ev.currentTarget, Object.fromEntries(fields.map((i) => [i.dataset.k, i.value.trim()])));
    d.addEventListener('cancel', (ev) => { ev.preventDefault(); done(null); });
    showFieldDialog(d, $('[data-k]', d), { submit: () => $('[data-save]', d).click() });
  });
  const editTrackTags = async (id) => {
    const gen = navGen;
    let cur; try { cur = await api('GET', `/library/tracks/${id}/edit`); } catch (e) { return toast(e.message, 'error'); }
    if (gen !== navGen) return;
    let closed = false;
    await editTagsDialog(cur, async (val) => {
      if (val.undo) await api('DELETE', `/library/tracks/${id}/edit`); else await api('PUT', `/library/tracks/${id}/edit`, val);
      toast(val.undo ? 'Back to the file’s info' : 'Saved on this node');
      const gen = navGen; const view0 = state.view;
      const a = closed ? document.activeElement : null;
      const had = !!(closed && keyedLast && a && main.contains(a));
      const mrow = had && a.closest ? a.closest('.mrow') : null;
      const tr = had && a.closest ? a.closest('.track') : null;
      const sel = !had ? null
        : a.id ? `#${CSS.escape(a.id)}`
        : mrow && mrow.dataset.mrow != null ? `[data-mrow="${CSS.escape(mrow.dataset.mrow)}"] [${a.hasAttribute('data-mplay') ? 'data-mplay' : 'data-mmore'}]`
        : a.dataset.mdel != null ? `[data-mdel="${CSS.escape(a.dataset.mdel)}"]`
        : a.hasAttribute('data-mmmore') ? '[data-mmmore]'
        : tr && tr.dataset.tid != null ? `[data-tid="${CSS.escape(tr.dataset.tid)}"] [data-act="${CSS.escape(a.dataset.act || 'more')}"]`
        : null;
      const act = watchAct(had && !!sel);
      libraryChangedNow();
      if (state.mineSt) { state.mineSt.gen++; Object.assign(state.mineSt, { next: null, loaded: false, local: null }); }
      if (state.view === 'library') render(); else if (state.view === 'item') renderAfterTyping();
      if (had && sel) {
        try {
          while (lastDrawing && lastDrawing.on) await lastDrawing.done.catch(() => {});
          if (sel === '#mmq') {
            if (!act.acted() && navGen === gen && state.view === view0 && lostFocus()) { const q = $('#mmq', main); if (q && shown(q)) q.focus({ preventScroll: true }); }
            return;
          }
          while (view0 === 'library' && state.view === 'library' && state.mineSt && state.mineSt.loadP) { const p = state.mineSt.loadP; await p.catch(() => {}); if (!state.mineSt || state.mineSt.loadP === p) break; }
        } finally { act.stop(); }
        if (!act.acted() && navGen === gen && state.view === view0 && lostFocus()) {
          const to = $(sel, main) || $(`[data-tid="${CSS.escape(String(id))}"] [data-act="more"], #mmfiles [data-mmore], #mmfiles [data-mplay], #mmfiles [data-mdel], #mmlist [data-mmretry], #imore, [data-failed] [data-retry]`, main);
          if (to && !to.disabled && shown(to)) to.focus({ preventScroll: true });
        }
      }
    });
    closed = true;
  };
  // (where the keyboard goes on once the song has left the list: keepMenuRowFocus, around it)
  const removeFromLibrary = async (id, title) => {
    // (its file, asked while the question is open: Bring back names the file, not the song, and the
    // node has no file for it once it is out)
    const file = api('GET', `/library/tracks/${id}`).then((t) => (t && t.file && t.file.path) || null, () => null);
    const name = songTitle({ title });
    const ok = await choiceDialog({ title: 'Remove from the library?', text: `“${name}” leaves the library; the file stays where it is and scans skip it. Your library › Node library can bring it back.`, choices: [{ label: 'Remove', value: true, primary: true, danger: true }] });
    if (!ok) return;
    try {
      await api('DELETE', `/library/tracks/${id}`); toast('Removed from the library');
      state.trackCache.delete('track:' + id); state.tracksOld.delete('track:' + id);
      // (the kept searches' answers lose the song now: the search on screen is drawn again from its
      // kept answer, not asked again, so it would list the song until started again; withoutTrack)
      const mark = { id: Number(id), path: null, back: false, since: restoredPaths.length }; removedTracks.push(mark);
      file.then((f) => { mark.path = f; if (f && restoredPaths.slice(mark.since).includes(f)) mark.back = true; });
      for (const r of searchRuns.values()) for (const [src, a] of Object.entries(r.answers)) r.answers[src] = withoutTrack(a, src, id);
      libraryChangedNow(); render();
    } catch (e) { toast(e.message, 'error'); }
  };
  const editAlbumTags = async (albumId, title, artist) => {
    let saved = false; let closed = false;
    const onAlbum = () => state.view === 'item' && state.viewArg && state.viewArg.kind === 'album' && state.viewArg.id === `lib-${albumId}`;
    const redraw = async () => { if (!onAlbum()) return; await render(); if (keyedLast && onAlbum() && lostFocus()) { const m = $('#imore'); if (m) m.focus({ preventScroll: true }); } };
    await choiceDialog({
      title: 'Rename the album',
      text: 'Kept on this node; the files stay as they are.',
      field: { label: 'Album title', value: title || '' },
      choices: [{ label: 'Save', value: 'save', primary: true }],
      onPick: async ({ text, focusField }) => {
        if (!text) { toast('Give the album a name', 'error'); focusField(); return false; }
        await api('PUT', `/library/albums/${albumId}/edit`, { title: text, ...(artist != null ? { album_artist: artist } : {}) });
        saved = true; toast('Album renamed on this node'); libraryChangedNow();
        if (closed) await redraw(); // (cancelled while it was saved)
      },
    });
    closed = true; if (saved) await redraw();
  };
  // "Add music": one button, three ways in
  const addMusicDialog = async () => {
    const owner = isOwner();
    const pick = await choiceDialog({ title: 'Add music', text: 'Wherever the files are, they’re one library: albums, search and playback don’t change.', choices: [
      { label: 'Upload files', note: 'From this device to your homeserver, kept privately; a cut connection carries on where it stopped.', value: 'upload', primary: true },
      ...(owner ? [{ label: 'Add a folder or network share', note: 'Played where it is: a folder on the node’s machine, a NAS (WebDAV) or a cloud drive. Checked before it is saved.', value: 'folder' }] : []),
      ...(owner ? [{ label: 'Import collections', note: 'M3U, CSV or a Roon export; service playlists from their page under Settings › Music services.', value: 'import' }] : []),
    ] });
    if (pick === 'upload') { state.libUpload = true; state.libUploadFocus = true; if (state.view === 'library' && (state.viewArg || 'mine') === 'mine') render(); else setView('library', null); }
    if (pick === 'folder') addPlaceDialog();
    if (pick === 'import') setView('library', 'import');
  };
  const addPlaceDialog = async () => {
    const how = await choiceDialog({ title: 'Add a folder or network share', text: 'The node reads it now and plays from it; nothing is copied.', choices: [
      { label: 'A folder on the node’s machine', note: 'A disk or a mounted share (USB, NAS, SMB mounted on the machine).', value: 'folder', primary: true },
      { label: 'A WebDAV share', note: 'Nextcloud, ownCloud or a NAS over the network, with its login.', value: 'webdav' },
      { label: 'A cloud drive', note: 'Google Drive or OneDrive: sign in on Node library.', value: 'drive' },
    ] });
    if (how === 'folder') {
      let closed = false;
      const added = await choiceDialog({
        title: 'Add a folder',
        text: 'Its path on the node’s machine. The node checks it is there before saving it.',
        field: { label: 'Folder', value: '' },
        choices: [{ label: 'Add folder', value: 'add', primary: true }],
        onPick: async ({ text, focusField }) => {
          if (!text) { toast('Enter a folder path', 'error'); focusField(); return false; }
          const r = await api('POST', '/library/folders', { path: text });
          toast(r.scan_started ? 'Folder added: reading your files' : 'Folder added'); watchScan({ scanning: true });
          if (closed && state.view === 'library') render(); // (cancelled while it was added)
        },
      });
      closed = true; if (added) setView('library', 'node');
    }
    if (how === 'webdav') { const sh = await webdavDialog(); if (sh) { toast(`${sh.name} added; scanning`); setView('library', 'node'); } }
    if (how === 'drive') setView('library', 'node');
  };

  // A small dialog with a few choices; resolves to the picked value, or null (Esc, Cancel).
  // With `field` ({label, value}) it shows a text field and resolves to {value, text}.
  // A Pubky key from what someone pasted or scanned: the bare key, `pubky<key>`, `pubky://<key>/…`
  // or `pk:<key>`; null when it isn't one.
  const keyFrom = (raw) => { const k = bareKey(String(raw || '').trim()).split(/[/?#]/)[0].toLowerCase(); return PUBKY_KEY_RE.test(k) ? k : null; };
  // Scanning a key's QR code with the camera, where the browser reads QR codes itself (no library)
  const canScan = () => 'BarcodeDetector' in window && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const scanKey = () => new Promise((resolve) => {
    const d = document.createElement('dialog'); d.className = 'dialog scan-dialog'; d.setAttribute('aria-labelledby', 'scantitle');
    d.innerHTML = '<h2 id="scantitle">Scan their key</h2><p class="muted small">Point the camera at the QR code of their Pubky key, as Pubky Ring shows it.</p><video class="scan-video" playsinline muted></video><p class="muted small" data-scanmsg role="status"></p><div class="dialog-actions"><button class="btn" data-scanclose>Cancel</button></div>';
    document.body.appendChild(d);
    const video = $('video', d); const msg = $('[data-scanmsg]', d);
    let stream = null; let timer = null; let over = false;
    const tr = { open: () => d.open, close: (fromBack) => done(null, fromBack) };
    const done = (v, fromBack) => {
      if (over) return; over = true; clearTimeout(timer);
      if (stream) stream.getTracks().forEach((t) => t.stop());
      const k = transients.indexOf(tr); if (k >= 0) transients.splice(k, 1);
      if (d.open) { if (d.close) d.close(); else d.removeAttribute('open'); } d.remove(); if (fromBack !== true) popTransient(); resolve(v);
    };
    transients.push(tr); pushTransient();
    $('[data-scanclose]', d).onclick = () => done(null);
    d.addEventListener('cancel', (e) => { e.preventDefault(); done(null); });
    nameDialog(d); if (d.showModal) d.showModal(); else d.setAttribute('open', '');
    (async () => {
      try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }); } catch (e) { msg.textContent = `The camera isn’t available (${e.message || e.name}). Paste their key instead.`; return; }
      if (over) { stream.getTracks().forEach((t) => t.stop()); return; }
      video.srcObject = stream; try { await video.play(); } catch { /* shows the first frame anyway */ }
      // A browser can have the API without reading QR codes: the camera goes off and it says so
      let det; try { det = new window.BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { stream.getTracks().forEach((t) => t.stop()); video.srcObject = null; msg.textContent = `${hereName()} can’t read QR codes (${e.message || e.name}). Paste their key instead.`; return; }
      const look = async () => {
        if (over) return;
        try { for (const c of await det.detect(video)) { const k = keyFrom(c.rawValue); if (k) return done(k); msg.textContent = 'That QR code isn’t a Pubky key.'; } } catch { /* the next frame */ }
        timer = setTimeout(look, 250);
      };
      look();
    })();
  });
  // `layer`: opened over Now playing, it gets a history entry of its own, so Back closes it alone
  // `field.select`: what is typed takes the place of the value there now (a name, a number to change)
  const choiceDialog = ({ title, text, choices, field, layer, onPick, closeLabel }) => new Promise((resolve) => {
    const d = document.createElement('dialog'); d.className = 'dialog';
    d.innerHTML = `<h2>${esc(title)}</h2>${text ? `<p class="muted">${esc(text)}</p>` : ''}${field ? `<label class="dialog-field"><span class="muted small">${esc(field.label)}</span><input class="input" data-field value="${esc(field.value || '')}" aria-label="${esc(field.label)}"${field.placeholder ? ` placeholder="${esc(field.placeholder)}"` : ''}></label>` : ''}${choices.length ? `<div class="choices">${choices.map((c, i) => `<button class="btn choice ${c.primary ? 'primary' : ''}${c.danger ? ' danger' : ''}" data-ci="${i}"><span class="choice-label">${esc(c.label)}</span>${c.note ? `<span class="choice-note">${esc(c.note)}</span>` : ''}</button>`).join('')}</div>` : ''}<div class="dialog-actions"><button class="btn ${choices.length ? 'ghost' : 'primary'}" data-ci="-1">${esc(closeLabel || 'Cancel')}</button></div>`;
    document.body.appendChild(d);
    const tr = { layer: !!layer, open: () => d.open, close: (fromBack) => done(null, fromBack) };
    const done = (v, fromBack) => { const k = transients.indexOf(tr); if (k >= 0) transients.splice(k, 1); if (d.open) { if (d.close) d.close(); else d.removeAttribute('open'); } d.remove(); if (fromBack !== true) popTransient(!!layer && transients.some((t) => t.open())); resolve(v); };
    transients.push(tr); pushTransient(!!layer);
    let saving = false;
    const inp = field ? $('[data-field]', d) : null;
    $$('[data-ci]', d).forEach((b) => b.onclick = async () => {
      const i = Number(b.dataset.ci); if (i < 0) return done(null);
      const v = choices[i].value;
      const payload = inp ? { value: v, text: inp.value.trim() } : v;
      if (!onPick) return done(payload);
      if (saving) return;
      saving = true;
      const focusField = () => { if (inp && d.isConnected) inp.focus({ preventScroll: true }); };
      const setText = (msg, alert = false) => {
        if (!d.isConnected) return;
        let p = $('p.muted', d);
        if (!p) {
          p = document.createElement('p');
          p.className = 'muted';
          const h = $('h2', d);
          if (h) h.after(p); else d.prepend(p);
        }
        p.textContent = msg;
        if (alert) { p.removeAttribute('role'); void p.offsetWidth; p.setAttribute('role', 'alert'); }
        else p.removeAttribute('role');
        nameDialog(d, true);
      };
      const ok = await holdDialog(d, b, inp ? [inp] : [], () => onPick({ value: v, text: inp ? inp.value.trim() : '', focusField, setText }, b), () => { if (lostFocus()) (inp || b).focus({ preventScroll: true }); });
      saving = false;
      if (ok && d.isConnected) done(payload);
    });
    d.addEventListener('cancel', (e) => { e.preventDefault(); done(null); });
    if (field) {
      const go = $('.choice.primary', d) || $('.choice', d);
      if (field.required && go) needsText(inp, go);
      showFieldDialog(d, inp, { described: true, select: !!field.select, submit: () => { if (go && !go.disabled) go.click(); } });
    } else {
      // (a held Enter or Space that opened the dialog presses none of its choices: it focuses the first, a Delete too)
      d.addEventListener('keydown', heldKey);
      nameDialog(d, true); if (d.showModal) d.showModal(); else d.setAttribute('open', ''); const first = $('.choice', d) || $('[data-ci="-1"]', d); if (first) first.focus();
    }
  });
  // Comments (TASK-pinakes-social-ux.md B1): social v1 notes whose parent is the item's link, read
  // from Nexus by parent; reply to one, delete your own. One handler per section, by delegation.
  const commentRow = (c) => `<li class="comment" data-cpost="${esc(c.post)}"><div class="comment-head"><b>${esc(c.name || `${c.author.slice(0, 8)}…`)}</b> <span class="muted small">${c.at ? esc(ago(Math.floor(c.at / 1000))) : ''}</span></div><p class="comment-text">${esc(c.content)}</p><div class="toolbar">${c.replies ? `<button class="btn ghost sm" data-creplies="${esc(c.post)}" data-n="${esc(c.replies)}" aria-expanded="false">${countOf(c.replies, 'replies', 'reply')}</button>` : ''}<button class="btn ghost sm" data-creply="${esc(c.post)}">Reply</button>${c.mine ? `<button class="btn ghost sm" data-cdel="${esc(c.post)}">Delete</button>` : ''}</div><div class="comment-sub"></div></li>`;
  // (that a comment is public says the box itself, "Add a public comment": the line under every thread
  // that said it is now the boxes' description, read out by a screen reader, not drawn)
  const commentForm = (label) => `<form class="comment-form"><textarea class="input" name="content" rows="2" maxlength="2000" placeholder="${esc(label)}" aria-label="${esc(label)}" aria-describedby="cpublic" required></textarea><button class="btn primary sm" disabled>Post</button></form>`;
  // "Post about this" (B2): a public social v1 note with the item as its embed, so any Pubky app
  // (pubky.app among them) shows it with the item's card.
  const postAbout = async (uri, title) => {
    await choiceDialog({
      title: 'Post about this',
      text: `A public post on your homeserver with ${title ? `“${title}”` : 'this'} attached; Pubky apps show it with its card.`,
      field: { label: 'What you want to say', value: '' },
      choices: [{ label: 'Post', value: true, primary: true }],
      onPick: async ({ text, focusField }) => {
        if (!text) { toast('Write something to post', 'error'); focusField(); return false; }
        await api('POST', '/posts', { uri, content: text });
        toast('Posted');
      },
    });
  };
  // What someone is typing survives the page's re-renders (an item still being read renders
  // again every few seconds): kept per item, and per comment for a reply
  const commentDrafts = new Map();
  // (a reply box closed with Reply or Escape stays closed when the page draws again; what was typed is
  // there again with the next Reply)
  const closedReplies = new Set();
  // (open reply threads per item: kept across same-visit redraws from the last answer without extra reads)
  const openReplies = new Set();
  const replyCache = new Map(); // "${uri}|${post}" -> { items, stale, delSeq, readSeq, nexus, n, over20, again, gone, goneAt, lastDelSeq }
  const replyDeletedSeqs = new Map(); // "${uri}|${post}" -> commentDelSeq[]
  // (Nexus drops a deleted reply within seconds: a count that is still higher after a minute is someone's new reply)
  const GONE_MS = 60000;
  const goneOf = (c) => (c && c.gone && Date.now() - c.goneAt < GONE_MS ? c.gone : 0);
  const replyPostSeqs = new Map(); // "${uri}|${post}" -> postSeq[]
  let openRepliesNav = -1;
  let commentShowSeq = 0; let replyReadSeq = 0; const replyReadLast = new Map(); // (per thread, its newest read: an older one that answers later says nothing)
  // (a read of replies that hangs ends, or the page would wait for it before it draws again. The node asks
  // Nexus twice for them, 30 s each at the most: longer than both)
  const REPLIES_READ_MS = 65000;
  const timedCommentGet = async (path) => {
    const ac = new AbortController();
    ac.signal.why = new Error('The node didn’t answer in time; try again.');
    const cut = setTimeout(() => ac.abort(ac.signal.why), REPLIES_READ_MS);
    try { return await api('GET', path, undefined, { signal: ac.signal }); } finally { clearTimeout(cut); }
  };
  // (a comment or reply on its way: its box, drawn again meanwhile, can't send it a second time)
  const commentsSending = new Set();
  // (a deleted comment stays gone, also when a read asked before the delete answers after it, or Nexus still has it)
  let commentDelSeq = 0;
  const commentsDeleted = new Map();
  // (Nexus keeps a deleted comment that has replies as "[DELETED]": list it only while it still has replies)
  const goneHere = (c) => commentsDeleted.has(c.post) && !(c.content === '[DELETED]' && (c.replies || 0) > 0);
  // (the focus after a delete, handed to the read under way, also when the page is drawn once more before it answers)
  const commentDelFocus = new Map(); // item's uri -> { typing, act, gen }
  const takeDelFocus = (uri) => { const df = commentDelFocus.get(uri); commentDelFocus.delete(uri); return df && df.gen === navGen ? df : null; };
  // (cursor position inside a comment or reply box survives a whole-page redraw as well)
  let commentRedrawSel = null;
  document.addEventListener('pointerdown', () => { commentRedrawSel = null; }, true);
  document.addEventListener('keydown', () => { commentRedrawSel = null; }, true);
  const saveCommentPlace = () => {
    const a = document.activeElement; const s = a && a.closest && a.closest('#icomments[data-curi]');
    if (a && s && a.matches('form.comment-form textarea')) {
      commentRedrawSel = { uri: s.dataset.curi, key: `${s.dataset.curi}|${(a.form && a.form.dataset.replyTo) || ''}`, at: [a.selectionStart, a.selectionEnd, a.selectionDirection], gen: navGen };
    } else if (!lostFocus() || commentRedrawSel?.gen !== navGen) commentRedrawSel = null;
  };
  let heldPostEnter = false;
  document.addEventListener('keyup', (e) => { if (e.key === 'Enter') heldPostEnter = false; }, true);
  document.addEventListener('pointerdown', () => { heldPostEnter = false; }, true);
  window.addEventListener('blur', () => { heldPostEnter = false; });
  // (or a comment just posted, or the reply list read right after it, until the list shows it: its box is empty then, and the focus still on Post)
  const commentWriting = () => !!$('.comment-form button[aria-busy="true"], .comment-sub[data-rloading]') || $$('.comment-form textarea, #htags input[data-htag-add]').some((t) => t.value.trim() || t === document.activeElement);
  // (the notes box, open, too)
  const commentTyping = () => !!$('#notesedit:not([hidden])') || commentWriting();
  // (Settings: a field being typed in, or typed in and not saved: a sign-in, a password, a token, a chosen
  // file. A save that draws nothing leaves its fields as saved: their `defaultValue`, or empty)
  const settingTyped = () => state.view === 'settings' && $$('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea', main).some((t) => (t.value !== t.defaultValue || t === document.activeElement)); // (also on a page of Settings not on screen now: it is drawn again with the others)
  // Draws the page again, or, with a comment, a tag or a setting being typed on it, once that is done (one
  // redraw, however often it was asked for; none when another page is opened)
  let typingDraw = -1; // (navGen of the page whose redraw waits)
  const renderAfterTyping = () => {
    const typing = () => commentWriting() || settingTyped();
    if (!typing()) { render(); return; }
    const gen = navGen; if (typingDraw === gen) return; typingDraw = gen;
    const look = () => setTimeout(() => { if (gen !== navGen) return; if (typing()) { look(); return; } typingDraw = -1; render(); }, 250);
    look();
  };
  const mountComments = (sec) => {
    if (openRepliesNav !== navGen) { openReplies.clear(); replyCache.clear(); replyDeletedSeqs.clear(); replyPostSeqs.clear(); replyReadLast.clear(); openRepliesNav = navGen; }
    const uri = sec.dataset.curi; const body = $('.comments-body', sec);
    const draftKey = (f) => `${uri}|${(f && f.dataset.replyTo) || ''}`;
    const fill = (f, text) => { if (!f || !text) return; f.elements.content.value = text; f.querySelector('button').disabled = commentsSending.has(draftKey(f)); };
    const setReplyExpanded = (li, on) => { const b = li && $(':scope > .toolbar [data-creply]', li); if (b) b.setAttribute('aria-expanded', on ? 'true' : 'false'); };
    const openReply = (li, post) => {
      const sub = $(':scope > .comment-sub', li); if (!$(':scope > form.comment-form', sub)) { sub.insertAdjacentHTML('afterbegin', commentForm('Reply')); { const f = $(':scope > form.comment-form', sub); f.dataset.replyTo = post; f.elements.content.dataset.reply = post; } // (on the box too: a redraw finds the focus by it, never in the box of another comment
        fill($(':scope > form.comment-form', sub), commentDrafts.get(`${uri}|${post}`)); }
      closedReplies.delete(`${uri}|${post}`);
      setReplyExpanded(li, true);
      return $(':scope > form.comment-form', sub);
    };
    const closeReply = (li, focusBtn = false) => {
      const f = li && $(':scope > .comment-sub > form.comment-form', li); if (!f) return;
      closedReplies.add(draftKey(f));
      f.remove();
      setReplyExpanded(li, false);
      if (focusBtn) { const b = $(':scope > .toolbar [data-creply]', li); if (b) b.focus({ preventScroll: true }); }
    };
    // The comments the node couldn't read are not "No comments yet": a failed read says why with
    // Try again (it was the bare error, nothing to press), and a thread Nexus didn't give (indexed:
    // false) says so, with Try again, or, on a node whose Discover is off (it reads nothing from Pubky
    // until it is on), what turns it on in Settings › Discover: with no email or website, Add it as
    // Home says; with one the node keeps but couldn't start Discover from, Open Settings › Discover
    // (Save there starts it again, or says why not). No alert role: a page still being read draws again every few
    // seconds, and would say it again each time
    const again = '<button class="btn sm again" type="button" data-cagain>Try again</button>';
    const unread = async () => {
      const ns = await api('GET', '/node/settings').catch(() => null);
      if (ns && ns.discovery === false && !(ns.contact || '').trim()) return '<p class="muted small" data-cunread>Comments from people on Pubky show up here once the node has your email or website. <button class="btn sm lineact" type="button" data-ccontact>Add it</button></p>';
      if (ns && ns.discovery === false) return '<p class="muted small" data-cunread>Comments from people on Pubky can’t be read while music from Pubky is off. <button class="btn sm lineact" type="button" data-ccontact>Open Settings › This node</button></p>';
      return `<p class="muted small" data-cunread>Comments from people on Pubky couldn’t be read just now. ${again}</p>`;
    };
    // (only the newest read draws: a slow Try again read that comes back after a post's redraw
    // doesn't hide the comment just posted)
    let reads = 0;
    // (the comment box; the section's heading after a tap on a phone, where the box would bring the keyboard up)
    const liveSec = () => (sec.isConnected ? sec : $$('[data-curi]', main).find((s) => s.dataset.curi === uri));
    const settledSec = async () => { let cs = liveSec(); while (cs && cs.isConnected && cs._loading && cs._showing) { await cs._showing; cs = liveSec(); } return cs; };
    const rowOf = (post, cs = sec) => { const b = cs && $('.comments-body', cs); return b ? $$('li.comment', b).find((x) => x.dataset.cpost === post) : null; };
    const focusTop = (typing, cs = sec) => { const box = typing && cs && $('.comments-body > form.comment-form textarea', cs); if (box) box.focus({ preventScroll: true }); else { const h = cs && $('h3', cs); if (h) focusPage(h); } };
    // (the comment or reply box of this section someone is typing in, if any)
    const typingBox = () => { const a = document.activeElement; return a && a.matches('form.comment-form textarea') && body.contains(a) ? a : null; };
    // (reopen previously expanded threads from their last answer so a redraw doesn't close them or
    // fire extra /comments?post= reads while the item is still loading)
    const restoreOpen = (root, meta = { delSeq: commentDelSeq, readSeq: 0, nexus: true }, seen = null, only = null) => {
      if (!seen) {
        seen = new Set();
        for (let p = root.closest && root.closest('li.comment'); p; p = p.parentElement && p.parentElement.closest('li.comment')) seen.add(p.dataset.cpost);
      }
      for (const li of $$(':scope > ul.comments > li.comment, :scope > ul > li.comment', root)) {
        const post = li.dataset.cpost; const rkey = `${uri}|${post}`;
        if (seen.has(post)) continue;
        const sub = $(':scope > .comment-sub', li);
        const existing = $(':scope > .comment-replies', sub);
        const nextSeen = new Set(seen); nextSeen.add(post);
        const rowMeta = (meta.byPost && meta.byPost.get(post)) || meta;
        if (rowMeta.readSeq) li._drawnSeq = rowMeta.readSeq;
        if (existing) { if (!only) restoreOpen(existing, meta, nextSeen); continue; }
        const dels = (!only || only.has(post)) && replyDeletedSeqs.get(rkey);
        const rowDelSeq = rowMeta.delSeq ?? commentDelSeq;
        const staleDels = dels ? dels.filter((s) => s > rowDelSeq).length : 0;
        const posts = (!only || only.has(post)) && replyPostSeqs.get(rkey);
        const rowReadSeq = rowMeta.readSeq || 0;
        const stalePosts = posts && rowReadSeq ? posts.filter((s) => s > rowReadSeq).length : 0;
        if (staleDels || stalePosts) setReplies(li, Math.max(0, repliesNow(li) + stalePosts - staleDels));
        const cached = replyCache.get(rkey); if (!cached) continue;
        const items = cached.items.filter((c) => !goneHere(c));
        const was = repliesNow(li); const now = items.length;
        const expected = !cached.over20 && now < 20 ? now : cached.n;
        // (the section's read counts more replies than are kept here, or fewer: the next opening reads them again)
        if (was !== expected) cached.again = true;
        // (one too many only because Nexus still counts a reply deleted here: clear `gone` only on an
        // indexed Nexus read asked after the latest delete whose count matches the kept rows)
        if (rowMeta.nexus && !cached.stale && !staleDels && rowDelSeq >= (cached.lastDelSeq || 0) && was <= expected) cached.gone = 0;
        const reconciled = !cached.over20 && now < 20 && was > now && was - now <= goneOf(cached)
          ? now
          : cached.over20 && was > cached.n && was - cached.n <= goneOf(cached)
            ? cached.n
            : was;
        if (!openReplies.has(rkey)) {
          if (reconciled !== was) setReplies(li, reconciled);
          continue;
        }
        const rbox = document.createElement('div');
        rbox.className = 'comment-replies';
        rbox.innerHTML = items.length ? `<ul class="comments">${items.map(commentRow).join('')}</ul>` : cached.stale ? '' : '<p class="muted small">No replies yet.</p>';
        if (cached.stale) rbox.insertAdjacentHTML('beforeend', '<p class="muted small" data-runread>Replies from people on Pubky couldn’t be read just now.</p>');
        sub.stale = cached.stale || !!cached.again;
        sub.appendChild(rbox);
        $$('[data-creply]:not([aria-expanded])', rbox).forEach((b) => b.setAttribute('aria-expanded', 'false'));
        setReplies(li, Math.max(reconciled, now));
        shownReplies(li);
        restoreOpen(rbox, {
          delSeq: cached.delSeq ?? rowDelSeq,
          readSeq: cached.readSeq || 0,
          nexus: !!rowMeta.nexus && !cached.stale,
          byPost: new Map(items.map((c) => [c.post, {
            delSeq: c.delSeq ?? cached.delSeq ?? rowDelSeq,
            readSeq: c.readSeq ?? cached.readSeq ?? 0,
            nexus: c.nexus !== undefined ? c.nexus : (!cached.stale && !!rowMeta.nexus),
          }])),
        }, nextSeen);
      }
    };
    // (someone typing in a comment box keeps it: the redraw would drop the focus to the page,
    // where Space pauses and the arrows skip songs; the same box gets it back, the cursor where it was)
    const draw = (box, html, meta = { delSeq: commentDelSeq, readSeq: 0, nexus: true }) => {
      // (looked for in `box` itself: replies read before a redraw are drawn into the section that came after)
      const a = document.activeElement; let saved = null;
      const typing = a && a.matches('form.comment-form textarea') && box.contains(a)
        ? { key: draftKey(a.form), post: a.form.dataset.replyTo, at: [a.selectionStart, a.selectionEnd, a.selectionDirection], chain: (() => { const out = []; for (let c = a.closest('li.comment'); c && box.contains(c); c = c.parentElement && c.parentElement.closest('li.comment')) out.push(c.dataset.cpost); return out; })() }
        : (commentRedrawSel && commentRedrawSel.uri === uri && commentRedrawSel.gen === navGen && lostFocus()
          ? (saved = commentRedrawSel, commentRedrawSel = null, { key: saved.key, post: saved.key.slice(uri.length + 1), at: saved.at, chain: [] })
          : null);
      box.innerHTML = html;
      $$('[data-creply]', box).forEach((b) => b.setAttribute('aria-expanded', 'false'));
      restoreOpen(box, meta);
      fill($(':scope > form.comment-form', box), commentDrafts.get(`${uri}|`));
      for (const [k, text] of commentDrafts) {
        const [u, post] = [k.slice(0, k.lastIndexOf('|')), k.slice(k.lastIndexOf('|') + 1)];
        const li = u === uri && post && !closedReplies.has(k) ? $$('li.comment', box).find((x) => x.dataset.cpost === post) : null;
        if (li) fill(openReply(li, post), text);
      }
      // (a reply box still empty has no draft to open it again: it opens for the focus)
      const li = typing && typing.post ? $$('li.comment', box).find((x) => x.dataset.cpost === typing.post) : null;
      const openSavedReply = () => (li && !closedReplies.has(typing.key) ? openReply(li, typing.post) : null);
      const f = typing && ($$('form.comment-form', box).find((x) => draftKey(x) === typing.key) || (saved ? openSavedReply() : (li ? openReply(li, typing.post) : null)));
      if (f) { const ta = f.elements.content; ta.focus({ preventScroll: true }); ta.setSelectionRange(...typing.at); }
      else if (typing) {
        // (typing deeper in a thread that collapsed or went: keep the draft and move focus to the nearest button still there)
        const near = typing.chain.map((p) => $$('li.comment', box).find((x) => x.dataset.cpost === p)).find(Boolean) || box.closest('li.comment');
        const to = near && ($(':scope > .toolbar [data-creplies]', near) || $(':scope > .toolbar [data-creply]', near)); // (none left: not the comment box, the rest of the reply would be typed there)
        if (to) to.focus({ preventScroll: true });
        else { const h = $('h3', box.closest('[data-curi]') || sec); if (h) focusPage(h); }
      }
    };
    const show = () => {
      const p = (async () => {
        const n = ++reads; const fresh = () => n === reads && sec.isConnected;
        const delSeq0 = commentDelSeq;
        const seq = ++commentShowSeq;
        sec._loading = true;
        try {
          let t; try { t = await timedCommentGet(`/comments?uri=${encodeURIComponent(uri)}`); } catch (e) {
            if (!fresh()) return;
            sec._loading = false;
            const df = takeDelFocus(uri);
            const failed = `<div class="notice warn retry" data-cunread>Couldn’t read the comments: ${esc(e.message)} ${again}</div>`;
            // (someone typing keeps their box, and the focus in it: only the notice changes)
            const a = typingBox(); const was = a && $('[data-cunread]', body); const top = a && $(':scope > form.comment-form', body);
            if (was) was.outerHTML = failed; else if (top) top.insertAdjacentHTML('afterend', failed); else body.innerHTML = failed;
            if (df) { if (!df.act.acted() && sec.isConnected && lostFocus()) { const ag = $('[data-cagain]', body); if (ag) ag.focus({ preventScroll: true }); } df.act.stop(); }
            return;
          }
          if (!fresh()) return;
          const note = t.indexed === false ? await unread() : (t.comments || []).some((c) => !goneHere(c)) ? '' : '<p class="muted small">No comments yet.</p>';
          if (!fresh()) return;
          const comments = (t.comments || []).filter((c) => !goneHere(c));
          sec._loading = false;
          sec._drawnSeq = seq;
          draw(body, `${commentForm('Add a public comment')}${comments.length ? `<ul class="comments">${comments.map(commentRow).join('')}</ul>` : ''}${note}<p id="cpublic" hidden>A comment is a public post on your homeserver, so every Pubky app shows it.</p>`, { delSeq: delSeq0, readSeq: seq, nexus: t.indexed !== false });
          const df = takeDelFocus(uri);
          if (df) { if (!df.act.acted() && sec.isConnected && lostFocus()) focusTop(df.typing); df.act.stop(); }
        } finally { if (n === reads) sec._loading = false; }
      })();
      sec._showing = p;
      return p;
    };
    // The count beside a comment is the replies listed under it. The node reads 20 at most and leaves
    // out what is no comment (a rating, a picture), so a longer thread keeps its number
    const setReplies = (li, n) => {
      const own = replyCache.get(`${uri}|${li.dataset.cpost}`); if (own) own.n = n;
      const parentLi = li.parentElement && li.parentElement.closest('li.comment');
      if (parentLi) {
        const ce = replyCache.get(`${uri}|${parentLi.dataset.cpost}`);
        if (ce) ce.items = ce.items.map((x) => (x.post === li.dataset.cpost ? { ...x, replies: n, delSeq: commentDelSeq, readSeq: commentShowSeq, nexus: false } : x));
      }
      let b = $(':scope > .toolbar [data-creplies]', li);
      if (!b) { if (!n) return; $(':scope > .toolbar', li).insertAdjacentHTML('afterbegin', `<button class="btn ghost sm" data-creplies="${esc(li.dataset.cpost)}"></button>`); b = $(':scope > .toolbar [data-creplies]', li); }
      if (!n) { const had = document.activeElement === b; b.remove(); if (had) { const r = $(':scope > .toolbar [data-creply]', li); if (r) r.focus({ preventScroll: true }); } return; }
      b.dataset.n = String(n); b.textContent = countOf(n, 'replies', 'reply');
    };
    const repliesNow = (li) => { const b = $(':scope > .toolbar [data-creplies]', li); return b ? Number(b.dataset.n) || 0 : 0; };
    // The replies are listed in a box of their own under the reply box: their button hides and shows it.
    // They are read at the first press, after a reply is posted, and again at the next press when the
    // last answer was an error or without Pubky's part (`stale`): what was read before stays until then
    const shownReplies = (li) => { const b = $(':scope > .toolbar [data-creplies]', li); const box = $(':scope > .comment-sub > .comment-replies', li); if (b) b.setAttribute('aria-expanded', String(!!box && !box.hidden)); };
    const replies = async (li, post, posted = false) => {
      if (!li || !li.isConnected) return;
      const rkey = `${uri}|${post}`;
      let sub = $(':scope > .comment-sub', li); let list = () => $(':scope > .comment-replies', sub);
      const replyMissing = (box, owner, res) => !openReplies.has(rkey) && (!box || (!res && !repliesNow(owner)));
      const had = list(); const again = posted || !had || (had.hidden && sub.stale);
      if (had) { had.hidden = posted ? false : !had.hidden; shownReplies(li); }
      if (posted || !had || !had.hidden) openReplies.add(rkey); else openReplies.delete(rkey);
      if (!again) return;
      const n = sub.reads = (sub.reads || 0) + 1;
      const delSeq0 = commentDelSeq;
      const gen = navGen; const readId = ++replyReadSeq; const seq = ++commentShowSeq; replyReadLast.set(rkey, readId);
      sub.dataset.rloading = String(n);
      let t = null; let why;
      try { t = await timedCommentGet(`/comments?post=${encodeURIComponent(post)}`); } catch (e) { why = e; }
      finally { if (n === sub.reads) delete sub.dataset.rloading; }
      if (gen !== navGen) return;
      if (sub.isConnected && n !== sub.reads) return; // (a later read lists them)
      if (!sub.isConnected) {
        const cs = await settledSec();
        if (gen !== navGen || replyReadLast.get(rkey) !== readId) return;
        const at = cs && rowOf(post, cs); const atSub = at && $(':scope > .comment-sub', at);
        const atList = atSub && $(':scope > .comment-replies', atSub);
        if (!atSub || atSub.reads || replyMissing(atList, at, t)) {
          if (!t && (!atSub || !atSub.reads) && !had && !replyCache.has(rkey)) openReplies.delete(rkey);
          return;
        }
        li = at; sub = atSub; list = () => $(':scope > .comment-replies', sub);
      }
      if (replyMissing(list(), li, t)) return;
      sub.stale = !t || t.indexed === false;
      if (!t) { const kept = replyCache.get(rkey); if (kept) kept.again = true; else if (!list()) openReplies.delete(rkey); shownReplies(li); toast(why.message, 'error'); return; }
      const raw = t.comments || [];
      const items = raw.filter((c) => !goneHere(c));
      let box = list();
      if (!box) { sub.insertAdjacentHTML('beforeend', '<div class="comment-replies"></div>'); box = list(); }
      const rows = () => $$(':scope > ul > li.comment', box);
      const seen = new Set(rows().map((x) => x.dataset.cpost)); const more = items.filter((c) => !seen.has(c.post));
      const rowMeta = { delSeq: delSeq0, readSeq: seq, nexus: !sub.stale };
      if (sub.stale && seen.size) {
        more.forEach((c) => $(':scope > ul', box).insertAdjacentHTML('beforeend', commentRow(c))); // (only this node's own: added to those already listed)
        restoreOpen(box, rowMeta, null, new Set(more.map((c) => c.post)));
      } else {
        draw(box, items.length ? `<ul class="comments">${items.map(commentRow).join('')}</ul>` : sub.stale ? '' : '<p class="muted small">No replies yet.</p>', rowMeta);
      }
      $$('[data-creply]:not([aria-expanded])', box).forEach((b) => b.setAttribute('aria-expanded', 'false'));
      if (sub.stale && !$(':scope > [data-runread]', box)) box.insertAdjacentHTML('beforeend', '<p class="muted small" data-runread>Replies from people on Pubky couldn’t be read just now.</p>');
      const prev = replyCache.get(rkey);
      const prevCached = (sub.stale && seen.size && prev?.items) || [];
      const prevIds = new Set(prevCached.map((c) => c.post));
      const stamped = items.map((c) => ({ ...c, delSeq: delSeq0, readSeq: seq, nexus: !sub.stale }));
      const cachedItems = sub.stale && seen.size ? [...prevCached.filter((c) => !goneHere(c)), ...stamped.filter((c) => !prevIds.has(c.post))] : stamped;
      const goneInRead = raw.filter(goneHere).length;
      const gone = sub.stale ? Math.max(goneOf(prev), goneInRead) : goneInRead;
      const was = repliesNow(li); const now = rows().length;
      const over20 = !!(was > 20 || (prev && prev.over20 && (sub.stale || was >= 20 || now + goneInRead >= 20))); // (a read without Nexus can't tell that the rest is gone)
      const keep = sub.stale || ((was >= 20 || over20) && !(posted && typeof posted === 'object' && posted.was < 20 && posted.post && rows().some((x) => x.dataset.cpost === posted.post)) && !(now < 20 && !over20 && was - now <= gone));
      const shownCount = keep ? Math.max(was, now) : now;
      replyCache.set(rkey, { items: cachedItems, stale: sub.stale, delSeq: delSeq0, readSeq: seq, nexus: !sub.stale, n: shownCount, over20, gone, goneAt: goneInRead || !prev ? Date.now() : prev.goneAt, lastDelSeq: prev ? prev.lastDelSeq || 0 : 0 });
      setReplies(li, shownCount);
      shownReplies(li);
    };
    sec._show = show; sec._replies = replies;
    // Post wakes up once there is something to post
    sec.addEventListener('input', (e) => {
      const f = e.target.closest('form.comment-form'); if (!f) return;
      const text = f.elements.content.value; f.querySelector('button').disabled = !text.trim() || commentsSending.has(draftKey(f));
      if (text.trim()) commentDrafts.set(draftKey(f), text); else commentDrafts.delete(draftKey(f));
    });
    sec.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.closest('form.comment-form button')) heldPostEnter = true;
      else if (heldPostEnter && e.key === 'Enter' && e.repeat && e.target.closest('form.comment-form textarea')) { e.preventDefault(); return; }
      else if (e.key !== 'Enter') heldPostEnter = false;
      if (e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target.closest('button')) { e.preventDefault(); return; }
      if (!escKey(e)) return;
      const f = e.target.closest('form.comment-form');
      if (!f || !f.dataset.replyTo) return;
      e.preventDefault(); e.stopPropagation();
      closeReply(f.closest('li.comment'), true);
    });
    onBusy(sec, 'submit', async (e) => {
      const f = e.target.closest('form.comment-form'); if (!f) return; e.preventDefault();
      const content = f.elements.content.value.trim(); if (!content) return;
      const replyTo = f.dataset.replyTo || '';
      const li = replyTo ? f.closest('li.comment') : null;
      const hadReplies = li ? repliesNow(li) : 0;
      const had = f.contains(document.activeElement);
      // (Post isn't `disabled` while it sends, that would drop the focus to the page: onBusy marks it)
      const key = draftKey(f); if (commentsSending.has(key)) return;
      const b = f.querySelector('button'); commentsSending.add(key);
      const typing = shellMode() !== 'phone' || keyedLast; const act = watchAct(had, b);
      const boxes = () => $$('[data-curi]').filter((s) => s.dataset.curi === uri).flatMap((s) => $$('form.comment-form', s)).filter((x) => draftKey(x) === key);
      const focusSec = (cs, box = typing) => { if (had && !act.acted() && cs && cs.isConnected && lostFocus()) { const ag = $('[data-cagain]', cs); if (ag) ag.focus({ preventScroll: true }); else focusTop(box, cs); } };
      try {
        const postSeq = ++commentShowSeq;
        const created = await api('POST', '/comments', replyTo ? { reply_to: replyTo, content } : { uri, content });
        commentsSending.delete(key);
        // (posted: no draft any more, nor in a box drawn meanwhile, on this page or on it opened again;
        // what was typed after Post stays)
        if ((commentDrafts.get(key) || '').trim() === content) { commentDrafts.delete(key); closedReplies.delete(key); }
        boxes().forEach((x) => { const same = x.elements.content.value.trim() === content; if (same) x.elements.content.value = ''; const off = !x.elements.content.value.trim(); if (x !== f || !off) x.querySelector('button').disabled = off; });
        toast(replyTo ? 'Reply posted' : 'Comment posted');
        if (!replyTo) {
          let cur = liveSec();
          if (cur && cur._show) await cur._show();
          cur = await settledSec();
          if (b.isConnected && !f.elements.content.value.trim()) b.disabled = true;
          focusSec(cur);
          return;
        }
        // (the list may have been drawn again meanwhile)
        const cs = li.isConnected ? liveSec() : await settledSec();
        const at = li.isConnected ? li : rowOf(replyTo, cs); if (!at) { focusSec(cs); return; }
        const rkey = `${uri}|${replyTo}`;
        openReplies.add(rkey);
        const none = $(':scope > .comment-sub > .comment-replies > p:not([data-runread])', at); if (none) none.remove(); // ("No replies yet.")
        // (`was`: the count without this reply, or as a redraw meanwhile has it)
        const posted = created && created.post ? { post: created.post, was: at === li ? hadReplies : repliesNow(at) } : true;
        const listed = !!(created && created.post) && $$(':scope > .comment-sub > .comment-replies > ul > li.comment', at).some((x) => x.dataset.cpost === created.post);
        // (counted already: listed by a read that overtook the answer, but not in a thread longer than a read lists;
        // or by a redraw whose read started after this POST was sent)
        const more = repliesNow(at) > hadReplies;
        const drawnAfterPost = !!((at._drawnSeq || (cs && cs._drawnSeq)) > postSeq);
        if (!(listed ? hadReplies < 20 || more : at !== li && more && drawnAfterPost)) {
          const pseqs = replyPostSeqs.get(rkey) || []; pseqs.push(postSeq); replyPostSeqs.set(rkey, pseqs);
          setReplies(at, repliesNow(at) + 1); shownReplies(at); // (counted also when the replies can't be read now)
        }
        // The empty reply box goes, and the keyboard with it on to the replies, or Reply
        const open = $(':scope > .comment-sub > form.comment-form', at); const gone = !open || !open.elements.content.value.trim();
        const mine = (had && !act.acted()) || (!!open && open.contains(document.activeElement));
        if (open && gone) { open.remove(); setReplyExpanded(at, false); }
        const on = () => { if (mine && gone && at.isConnected && lostFocus()) { const to = $(':scope > .toolbar [data-creplies]', at) || $(':scope > .toolbar [data-creply]', at); if (to) to.focus({ preventScroll: true }); } };
        on(); await (cs && cs._replies ? cs._replies(at, replyTo, posted) : replies(at, replyTo, posted)); if (!act.acted()) on();
      } catch (err) {
        commentsSending.delete(key); b.disabled = false; boxes().forEach((x) => { x.querySelector('button').disabled = !x.elements.content.value.trim(); }); toast(err.message, 'error');
        // (drawn again meanwhile, its comments perhaps still being read: the new box comes with them)
        const cs = f.isConnected ? sec : await settledSec();
        const x = f.isConnected ? f : boxes().find((y) => cs && cs.contains(y));
        if (!x) focusSec(cs, typing && !replyTo); // (a reply whose thread the redraw closed: not the comment box, the rest of it would be typed there)
        else if (had && !act.acted() && lostFocus()) { const p = x.querySelector('button'); (p.disabled ? x.elements.content : p).focus({ preventScroll: true }); }
      } finally { act.stop(); }
    });
    onBusy(sec, 'click', async (e) => {
      if (e.target.closest('[data-ccontact]')) return openContact();
      // Try again reads them again; the focus, which was on it, goes to the new Try again when the
      // read fails again, else to the section's heading (not dropped to the page). Only when nothing
      // else took it meanwhile: not after a click or key of theirs during a slow read (typing a tag,
      // Play), as retryPage does for a page
      const agBtn = e.target.closest('[data-cagain]');
      if (agBtn) {
        const had = sec.contains(document.activeElement);
        const act = watchAct(had, agBtn);
        try { await show(); } finally { act.stop(); }
        if (had && !act.acted() && sec.isConnected && lostFocus()) { const b = $('[data-cagain]', sec); const h = $('h3', sec); if (b) b.focus({ preventScroll: true }); else if (h) focusPage(h); }
        return;
      }
      const r = e.target.closest('[data-creply]');
      if (r) {
        const li = r.closest('li.comment'); const sub = $('.comment-sub', li);
        if ($(':scope > form.comment-form', sub)) closeReply(li, true);
        else openReply(li, r.dataset.creply).elements.content.focus();
        return;
      }
      const rp = e.target.closest('[data-creplies]'); if (rp) { await replies(rp.closest('li.comment'), rp.dataset.creplies); return; }
      const d = e.target.closest('[data-cdel]');
      if (d) {
        const li0 = d.closest('li.comment'); const over0 = li0.parentElement.closest('li.comment'); // (now: the list may be drawn again meanwhile)
        const go = await choiceDialog({ title: 'Delete this comment?', text: 'It goes from your homeserver; apps that already showed it drop it once Nexus sees it gone.', choices: [{ label: 'Delete', value: true, primary: true, danger: true }] });
        if (!go) return;
        const delSeq = ++commentDelSeq;
        const had = !li0.isConnected || li0.contains(document.activeElement); const typing = shellMode() !== 'phone' || keyedLast; const act = watchAct(had, d);
        try {
          await api('DELETE', `/comments?post=${encodeURIComponent(d.dataset.cdel)}`); toast('Comment deleted');
          commentsDeleted.set(d.dataset.cdel, delSeq);
          const key = `${uri}|${li0.dataset.cpost}`; commentDrafts.delete(key); closedReplies.delete(key);
          // (out of what is kept for the next redraw, also when its row is not on the page just now)
          openReplies.delete(key); replyCache.delete(key);
          if (over0) {
            const pk = `${uri}|${over0.dataset.cpost}`; const ce = replyCache.get(pk);
            const gone = goneOf(ce) + (repliesNow(li0) ? 0 : 1); const goneAt = Date.now(); // (one with replies stays listed as "[DELETED]", and counted)
            if (ce) { ce.items = ce.items.filter((x) => x.post !== d.dataset.cdel); Object.assign(ce, { gone, goneAt }); ce.lastDelSeq = Math.max(ce.lastDelSeq || 0, delSeq); if (!ce.items.length) { openReplies.delete(pk); ce.n = Math.max(0, repliesNow(over0) - 1); if (!ce.n) ce.stale = false; } }
            else replyCache.set(pk, { items: [], stale: false, delSeq, readSeq: 0, nexus: false, n: Math.max(0, repliesNow(over0) - 1), over20: repliesNow(over0) > 20, gone, goneAt, lastDelSeq: delSeq });
            const seqs = replyDeletedSeqs.get(pk) || []; seqs.push(delSeq); replyDeletedSeqs.set(pk, seqs);
          }
          // (the list or the whole page may have been drawn again meanwhile, still with it)
          const cs = liveSec();
          const li = li0.isConnected ? li0 : rowOf(li0.dataset.cpost, cs);
          const mine = () => had && !act.acted() && !!cs && cs.isConnected && lostFocus();
          if (!li) {
            if (mine() && cs) {
              if (cs._loading) commentDelFocus.set(uri, { typing, act, gen: navGen });
              else { const ag = $('[data-cagain]', cs); if (ag) ag.focus({ preventScroll: true }); else focusTop(typing, cs); }
            }
            return;
          }
          // (the keyboard was on it: on to the next comment, the one before, the one it replied to, or the comment box)
          const row = (el) => (el && el.matches('li.comment') ? el : null);
          const ul = li.parentElement; const over = ul.closest('li.comment'); const next = row(li.nextElementSibling) || row(li.previousElementSibling) || over;
          li.remove(); if (over) setReplies(over, Math.max(0, repliesNow(over) - 1));
          // (the last one listed: the words of an empty list, unless more is there that isn't listed or couldn't be read)
          if (!$(':scope > li.comment', ul)) {
            if ((over && repliesNow(over)) || $(':scope > [data-cunread], :scope > [data-runread]', ul.parentElement)) {
              // Removing the whole .comment-replies box (not just ul) ensures clicking "N replies" re-reads remaining replies,
              // and keeps openReplies and [data-runread] in sync once every listed reply under a comment is deleted.
              if (over) {
                const pk = `${uri}|${over.dataset.cpost}`; const ce = replyCache.get(pk);
                if (!repliesNow(over) && ce) { ce.items = []; ce.n = 0; ce.stale = false; }
                ul.parentElement.remove();
                openReplies.delete(pk);
                shownReplies(over);
              } else ul.remove();
            } else {
              if (over) {
                const pk = `${uri}|${over.dataset.cpost}`; const ce = replyCache.get(pk);
                openReplies.delete(pk);
                if (ce) { ce.items = []; ce.n = 0; ce.stale = false; }
              }
              ul.outerHTML = `<p class="muted small">No ${over ? 'replies' : 'comments'} yet.</p>`;
            }
          }
          if (mine()) { const b = next && $(':scope > .toolbar button', next); if (b) b.focus({ preventScroll: true }); else focusTop(typing, cs); }
        } catch (err) { toast(err.message, 'error'); const cs = liveSec(); const li = li0.isConnected ? li0 : rowOf(li0.dataset.cpost, cs); const x = li && $(':scope > .toolbar [data-cdel]', li); if (had && !act.acted() && x && lostFocus()) x.focus({ preventScroll: true }); } finally { if ((commentDelFocus.get(uri) || {}).act !== act) act.stop(); }
      }
    });
    show();
  };
  // Importing a provider playlist asks once: keep that provider as each song's source, or Auto.
  // Imports in flight, by service and playlist: a redrawn list keeps their buttons off (no second import)
  const importing = new Set();
  // The playlist it asks about: the one pressed last (a press on another one while the play order is
  // still read takes over, and the press before it ends at once, so its button can be pressed again)
  let askingImport = null;
  const importPlaylist = async (b, service, id) => {
    const key = `${service}:${id}`; if (importing.has(key) || (askingImport && askingImport.key === key && askingImport.gen === navGen)) return false;
    const had = document.activeElement === b; const gen = navGen;
    const attr = { spotify: 'data-spl', soundcloud: 'data-scpl', tidal: 'data-tpl' }[service];
    const matches = () => (attr ? $$(`[${attr}]`).filter((x) => x.getAttribute(attr) === String(id)) : []);
    const curBtn = () => (b.isConnected ? b : matches()[0] || null);
    const svcLoading = () => {
      const d = $(`details[data-svc="${CSS.escape(service)}"]`, main);
      const host = d && d.open && !d.closest('[hidden], [inert]') ? d : null;
      const box = host && ((service === 'tidal' && $('#tidalpls', host)) || host);
      return !!(box && $('[data-loading]', box));
    };
    const name = SERVICE_NAMES[service] || service;
    if (askingImport) askingImport.over();
    const ask = askingImport = { key, gen }; const over = new Promise((res) => { ask.over = res; });
    const called = (b.getAttribute('aria-label') || '').replace(/^Import (playlist$)?/, ''); // (one without a name: "Import playlist")
    let how = null; let wait = null;
    try {
      let order = 'your play order';
      // (it is only words in the question: a node slow to answer holds it back 3 s at most)
      try { const o = await Promise.race([api('GET', '/play-order'), over, new Promise((res) => { wait = setTimeout(res, 3000); })]); if (o) order = o.order.map(srcName).join(' › '); } catch { /* keep the words */ }
      const cur = curBtn();
      const d = $(`details[data-svc="${CSS.escape(service)}"]`, main);
      const openHost = d && d.open && !d.closest('[hidden], [inert]') ? d : null;
      // (not over another page, another page of Settings, or a service closed meanwhile; a
      // scan-end refresh still showing [data-loading] keeps the import going; a failed list
      // reload says why instead of silently dropping the press)
      if (askingImport !== ask || navGen !== gen || (cur ? cur.closest('[hidden], [inert], details:not([open])') : !openHost)) return false;
      if (!cur && !svcLoading()) {
        const listBox = service === 'tidal' ? $('#tidalpls', openHost) : $(`#${service === 'spotify' ? 'spotmine' : 'scmine'}`, openHost);
        if (!listBox) {
          const sw = $('[data-src-on]', openHost);
          toast(sw && !sw.checked ? `Turn ${name} back on to import this playlist.` : `Sign in to ${name} again to import this playlist.`, 'error');
          if (had && lostFocus()) { const to = $('summary', openHost); if (to) to.focus({ preventScroll: true }); }
          return false;
        }
        const retry = service === 'tidal' ? $('[data-tretry]', listBox) : $(`#${service === 'spotify' ? 'spretry' : 'scmineretry'}`, listBox);
        const wrap = retry && retry.closest('[data-failed], p');
        const errText = wrap && [...wrap.childNodes].filter((n) => n.nodeType !== 1 || !n.matches('button')).map((n) => n.textContent).join('').trim();
        toast(retry ? (errText || `Couldn’t load ${name}’s service playlists — try again.`) : `That service playlist isn’t on ${name} any more.`, retry ? 'error' : undefined);
        if (had && lostFocus()) { const to = retry || $('summary', openHost); if (to) to.focus({ preventScroll: true }); }
        return false;
      }
      how = await choiceDialog({ title: called ? `Import “${called}”` : 'Import this playlist', text: 'Where should its songs play from?', choices: [
        { label: `Keep ${name}`, note: `Each song is pinned to its ${name} track.`, value: 'keep', primary: true },
        { label: 'Auto', note: `Each song plays from the first source that has it (${order}).`, value: 'auto' },
      ] });
    } finally { clearTimeout(wait); if (askingImport === ask) askingImport = null; }
    if (!how || importing.has(key)) {
      const cur = curBtn();
      const keep = had && gen === navGen && (!cur || document.activeElement === cur || lostFocus());
      if (keep && cur && lostFocus()) cur.focus({ preventScroll: true });
      return keep;
    }
    const act = watchAct(had, attr ? `[${attr}="${CSS.escape(String(id))}"]` : b);
    importing.add(key); b.disabled = true; matches().forEach((x) => { x.disabled = true; });
    try {
      const r = await api('POST', `/sources/${service}/playlists/${encodeURIComponent(id)}/import${how === 'keep' ? '?keep_source=true' : ''}`);
      const summary = r.playlist && r.playlist.summary;
      collectionMade(summary).catch(() => {});
      toast(`Imported “${(summary && summary.name) || called || 'collection'}”: ${countOf(r.imported, 'songs')}${r.kept ? `, ${countOf(r.kept, 'kept as links')}` : ''}${r.skipped ? `, ${r.skipped} skipped` : ''}${how === 'keep' ? `, pinned to ${name}` : ''}`, '', summary && summary.id ? { label: 'Open collection', run: () => setView('playlist', summary.id) } : null);
    }
    catch (e) { toast(e.message, 'error'); }
    finally {
      act.stop(); importing.delete(key); b.disabled = false;
      matches().forEach((x) => { x.disabled = false; });
      const cur = curBtn();
      if (had && !act.acted() && gen === navGen && cur && lostFocus()) cur.focus({ preventScroll: true });
    }
    const cur = curBtn();
    return !!(had && !act.acted() && gen === navGen && (!cur || document.activeElement === cur || lostFocus()));
  };
  // Theme: System (no attribute), or Light/Dark kept in this browser (index.html applies it early).
  const themePref = () => { try { return localStorage.getItem('pm.theme') || 'system'; } catch { return 'system'; } };
  // Two layouts (docs/ux/responsive.md; owner, 2026-11-04): phone under 600 px (bottom tabs and a
  // mini player) and desktop from 600 px (the sidebar and the full player bar), tablets included.
  // Settings › Appearance › Layout can force either: Phone at any width, Desktop from 480 px (a
  // narrower window has no room for the sidebar and the bar). The old choices map across:
  // Compact (the phone arrangement at any width) becomes Phone; Comfortable (the tablet rail from
  // 600 px, a phone below) becomes Automatic, which is now the desktop layout from 600 px.
  const LAYOUT_WAS = { compact: 'phone', comfortable: 'auto' };
  const layoutPref = () => {
    let v = 'auto';
    try { v = localStorage.getItem('pm.layout') || 'auto'; if (LAYOUT_WAS[v]) { v = LAYOUT_WAS[v]; if (v === 'auto') localStorage.removeItem('pm.layout'); else localStorage.setItem('pm.layout', v); } } catch { /* no storage */ }
    return v;
  };
  // A touch screen (a tablet in the desktop layout too): the player bar is one target that opens
  // Now playing, as on a phone; with a mouse its title and artist are links of their own
  const barPlain = () => shellMode() !== 'desktop' || !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  const coarsePhone = () => !!(window.matchMedia && window.matchMedia('(hover: none) and (pointer: coarse)').matches);
  const smallScreen = () => typeof screen === 'undefined' || !screen || !screen.width || !screen.height || Math.min(screen.width, screen.height) < 600;
  // (a small tablet's keyboard takes half its height: with a text field in use, that is no phone held sideways)
  const kbOnScreen = () => document.body.classList.contains('kb-open') || isTextInput(document.activeElement);
  const shellFor = (w, pref) => {
    if (pref === 'phone' || w < (pref === 'desktop' ? 480 : 600)) return 'phone';
    const h = window.innerHeight || w;
    if (pref !== 'desktop' && coarsePhone() && smallScreen() && w > h && w >= 660 && w < 1000 && h <= 440 && !(document.documentElement.dataset.shell === 'desktop' && kbOnScreen())) return 'phone';
    return 'desktop';
  };
  const shellMode = () => document.documentElement.dataset.shell || 'desktop';
  const densePref = () => { try { return localStorage.getItem('pm.dense') === '1'; } catch { return false; } };
  const setTheme = (v) => { try { if (v === 'system') localStorage.removeItem('pm.theme'); else localStorage.setItem('pm.theme', v); } catch { /* no storage */ } if (v === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = v; };
  // A slow first load says so after 2 s (UX sweep 11-01, A7): `el` gets the line while `still()`
  // is true and `el` is on the page
  const stillLoading = (el, text, still = () => true) => setTimeout(() => { if (el && el.isConnected && still() && !el.querySelector('.still-loading')) el.insertAdjacentHTML('beforeend', `<p class="muted small still-loading" role="status">${esc(text)}</p>`); }, 2000);
  // A button that needs text in a field: disabled (with the reason) until there is some.
  const needsText = (input, btn) => { if (!input || !btn) return; const sync = () => { const empty = !input.value.trim(); btn.disabled = empty; btn.title = empty ? `Type in “${input.getAttribute('aria-label') || input.placeholder || 'the field'}” first` : ''; }; input.addEventListener('input', sync); sync(); };
  // Escape outside an active IME composition (so Asian-script or accented candidate dismissal keeps the field).
  const escKey = (e) => e.key === 'Escape' && !e.isComposing && e.keyCode !== 229;
  const clearOnEsc = (f, apply = () => f.oninput(), keepOther = false) => {
    if (!f) return;
    f.onkeydown = (e) => { if (!escKey(e)) return; if (keepOther && f.value) e.stopPropagation(); f.value = ''; apply(); f.blur(); };
  };
