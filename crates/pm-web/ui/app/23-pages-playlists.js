        case 'playlists': {
          // A listener's collections and smart collections live on their own homeserver (no library imports: those are the owner's)
          const mine = isListener();
          const hasCollections = can('collections') || can('owner_music');
          // (each draw numbered: one that answers after a newer one was drawn draws nothing, its error
          // neither, so the newer list stays; one that answers first is drawn meanwhile)
          const plNavGen = navGen;
          const plDraw = state.plDraw = (state.plDraw || 0) + 1; const stale = () => plDraw < (state.plShown || 0) || navGen !== plNavGen;
          let got; try { got = await Promise.all([askPlaylists(), hasCollections ? api('GET', '/smart').catch(() => []) : [], mine ? api('GET', '/me/homeserver').catch(() => null) : null]); } catch (e) { if (stale()) return; throw e; }
          if (!mine && state.pubkyUser === undefined) pubkyKnown(() => stale()).then(() => { if (!stale() && state.view === 'playlists' && Array.isArray(state.playlists) && state.playlists.some((p) => p.synced === false)) render(); });
          const cachedFol = Array.isArray(state.followedCache) ? state.followedCache : null;
          const [, smarts, hs] = got; // (the list is in state.playlists, with what changed here since)
          if (state.view !== 'playlists' || stale()) return;
          state.plShown = plDraw;
          // Drawn again where it stands (the library changed, an import or a new playlist came in):
          // what is typed in the name and link boxes and its caret, the scroll and the focus stay.
          // Opening the page draws it from the start.
          const again = redrawing('playlists'); const place = again ? keepPlace() : null;
          const oldNone = again ? ($('.filter-none', main)?.textContent || '') : '';
          const typed = again ? ['filter'].map((id) => document.getElementById(id)).filter((el) => el && main.contains(el)).map((el) => ({ id: el.id, value: el.value, sel: [el.selectionStart, el.selectionEnd, el.selectionDirection || 'none'] })) : [];
          const hsNote = !hs ? '' : !hs.connected ? `<div class="notice" id="hsnote"><p>Your collections are kept on your own homeserver. Connect it once (one approval in Pubky Ring), then the ones you make here are yours.</p><button class="btn primary" data-hsconnect>Connect your homeserver</button></div>`
            : hs.lost ? `<div class="notice warn" role="alert" id="hsnote"><p>Your homeserver no longer lets this node in. These are the node’s copy; approve it again to change them.</p><button class="btn" data-hsconnect>Approve again</button></div>`
              : hs.pending ? `<p class="muted small" id="hsnote" role="status">${countOf(hs.pending, 'changes')} ${hs.pending === 1 ? 'waits' : 'wait'} on this node until your homeserver answers.</p>`
                : hs.stale ? '<p class="muted small" id="hsnote" role="status">The node couldn’t read all of your homeserver just now (it didn’t answer, was slow, or has more posts than the node reads at once): this list is the node’s copy.</p>' : '';
          const hasFilter = state.playlists.length > 12;
          const tileArt = (covers, name, pill, playBtn) => mosaic(covers, name).replace(' aria-hidden="true"', '').replace(/<\/div>$/, () => `${pill}${playBtn}</div>`);
          const plTile = (p) => {
            const pub = p.visibility === 'public';
            const pill = `<span class="pill tile-pill${pub ? ' ok' : ''}">${pub ? 'Public' : 'Private'}</span>`;
            const play = `<span class="tile-play" data-plplay="${esc(p.id)}" role="button" tabindex="0" title="Play" aria-label="Play ${esc(p.name || 'this collection')}">${icon('play')}</span>`;
            // (not on the homeserver yet: said as what it waits for, as the collection's page says it,
            // "saved to your homeserver on the next sync"; "waiting" alone didn't say for what)
            const showWaiting = (mine || !!state.pubkyUser) && p.synced === false;
            const sub = [plCount(p), showWaiting ? 'not synced yet' : '', p.description].filter(Boolean).join(' · ');
            const a11y = [p.name || 'Collection', pub ? 'Public' : 'Private', sub].filter(Boolean).join(', ');
            return `<div class="tile" data-pl="${esc(p.id)}" tabindex="0" role="button" aria-label="${esc(a11y)}">${tileArt(p.covers, p.name, pill, play)}<div class="t">${esc(p.name)}</div><div class="a">${esc(sub)}</div></div>`;
          };
          const folTile = (f, k) => {
            const unreadable = f.note && /can’t read/i.test(f.note);
            const stateWord = f.gone ? 'Unavailable' : f.unchecked ? 'Not checked' : unreadable ? 'Can’t be read' : f.note ? 'Offline' : '';
            const pill = stateWord ? `<span class="pill tile-pill">${stateWord}</span>` : '';
            const linkAttr = f.link ? ` data-link="${esc(f.link)}"` : '';
            const play = f.gone ? '' : `<span class="tile-play" data-fplay="${k}"${linkAttr} role="button" tabindex="0" title="Play" aria-label="Play ${esc(f.name || 'this collection')}">${icon('play')}</span>`;
            const byWho = f.gone || (!f.unchecked && f.note) ? null : f.unchecked ? 'Not checked yet' : countOf(f.items, 'songs');
            const sub = byWho == null ? (f.gone ? 'Removed by author' : f.note) : `${byWho} · by ${authorName(f.user)}`;
            const subHtml = byWho == null ? esc(sub) : `${esc(byWho)} · by ${authorKey(f.user)}`;
            const unfollow = (f.gone || f.note || f.unchecked) && f.link ? `<button type="button" class="btn sm tile-unfollow" data-funfollow="${k}"${linkAttr} aria-label="Unfollow ${esc(f.name || 'this collection')}">Unfollow</button>` : '';
            const a11y = [f.name || 'Collection', stateWord === 'Not checked' ? 'Not checked yet' : stateWord, sub].filter(Boolean).join(', ');
            return `<div class="tile" data-followed="${k}"${linkAttr} tabindex="0" role="button" aria-label="${esc(a11y)}">${tileArt(f.covers, f.name, pill, play)}<div class="t">${esc(f.name)}</div><div class="a">${subHtml}</div>${unfollow}</div>`;
          };
          const smartTile = (x) => {
            const play = `<span class="tile-play" data-splay="${esc(x.id)}" role="button" tabindex="0" title="Play" aria-label="Play ${esc(x.name || 'this smart collection')}">${icon('play')}</span>`;
            const what = smartSummary(x);
            const a11y = [x.name || 'Smart collection', 'Smart', what].filter(Boolean).join(', ');
            return `<div class="tile" data-smart="${esc(x.id)}" tabindex="0" role="button" aria-label="${esc(a11y)}">${tileArt(x.covers || [], x.name, '<span class="pill tile-pill">Smart</span>', play)}<div class="t">${esc(x.name)}</div>${what ? `<div class="a sub">${esc(what)}</div>` : '<div class="a"></div>'}</div>`;
          };
          const newAction = `${phoneMode() && offers('tags') ? `<button class="btn" id="pltagsview">${icon('tag')} Your tags</button>` : ''}<button class="btn" id="plideas" aria-label="Ideas" title="Ideas">${icon('playlist')}<span class="lbl"> Ideas</span></button><button class="btn primary" id="plnew" aria-haspopup="menu">${icon('plus')} New</button>${mine ? '' : '<input type="file" id="plimport" accept=".m3u,.m3u8,.csv,.xlsx" hidden><span id="plimportout" class="sr-only" aria-live="polite"></span>'}`;
          const colHeadHtml = hasFilter
            ? `<div class="section-head" id="plhead"><h3>Your collections</h3><span class="count" data-filtered=""></span>${filterBox('Filter collections')}</div>`
            : `<div id="plcolhead">${!mine || (cachedFol && cachedFol.length) ? '<div class="section-head"><h3>Your collections</h3></div>' : ''}</div>`;
          main.innerHTML = pageHead('Collections', state.playlists.length, newAction) + hsNote
            + (state.playlists.length
              ? `<section class="section">${colHeadHtml}<div class="grid" id="pllist">${state.playlists.map(plTile).join('')}</div></section>`
              : hs && !hs.connected ? '' : emptyState('playlist', 'No collections yet', mine ? 'Use New to create one, build one from tags or the queue, or add songs from any ⋯\u00a0menu. They’re kept on your own homeserver.' : phoneMode() ? 'Use New to create an empty collection or build one from tags.' : 'Use New to create an empty collection, build one from tags or the queue, or import a file.'))
            + '<div id="plfollowedBox"></div>'
            + (hasCollections ? `<section class="section"><div class="section-head"><h3>Smart collections</h3><button class="btn sm" id="smartnew">${icon('plus')} From tags</button></div><p class="muted small plsmart-note">Songs picked by rules over ${phoneMode() ? 'songs on this phone' : 'the library'} and your tags; they change as your tags and music do.</p>${mine && hs && hs.connected && !hs.lost && state.smartNeedsConnect ? '<div class="notice" id="hssmartnote"><p>Smart collections also need approval to keep settings on your homeserver. Approve this node once in Pubky Ring to sync yours.</p><button class="btn sm primary" type="button" data-hssmartconnect>Approve</button></div>' : ''}${smarts.length ? `<div class="grid" id="plsmart">${smarts.map(smartTile).join('')}</div>` : ''}</section>` : '');
          typed.forEach((t) => { const el = document.getElementById(t.id); if (el) el.value = t.value; });
          { const f = $('#filter', main); const listEl = $('#pllist', main); if (f && listEl) {
            const rows = $$('[data-pl]', listEl).map((el, k) => [el, `${state.playlists[k]?.name || ''} ${state.playlists[k]?.description || ''}`.toLowerCase()]);
            const none = filterNone(listEl, 'collection', oldNone);
            const apply = () => { const q = f.value.trim(); const lq = q.toLowerCase(); let n = 0; for (const [el, text] of rows) { el.hidden = !text.includes(lq); if (!el.hidden) n++; } listEl.hidden = !n; none(q, n); const shown = q ? `${fmtCount(n)} shown` : ''; $$('.page-head .count, #plhead .count', main).forEach((c) => { c.dataset.filtered = shown; }); };
            f.oninput = apply;
            clearOnEsc(f, apply);
            if (f.value.trim()) apply(); else none('', 0);
          } }
          const tv = $('#pltagsview'); if (tv) tv.onclick = () => setView('tags');
          const pib = $('#plideas'); if (pib) pib.onclick = () => setView('ideas');
          const hc = $('[data-hsconnect]', main); if (hc) hc.onclick = async () => { if (await homeserverDialog(!!(hs && hs.lost))) render(); };
          const hsc = $('[data-hssmartconnect]', main); if (hsc) hsc.onclick = async () => { if (await homeserverDialog(false)) render(); };
          const sn = $('#smartnew'); if (sn) sn.onclick = () => setView('smart-edit', 'new');
          const createEmpty = async () => {
            const gen = navGen;
            let made = null; let closed = false;
            const r = await choiceDialog({
              title: 'New collection',
              field: { label: 'Name', placeholder: 'e.g. Sunday morning', required: true },
              choices: [{ label: 'Create', value: 'create', primary: true }],
              onPick: async ({ text, focusField }) => {
                if (!text) { focusField(); return false; }
                made = await api('POST', '/playlists', { name: text });
                keepMade(made && made.summary);
                const staysPut = closed || gen !== navGen || state.view !== 'playlists';
                toast(`Created “${made && made.summary && made.summary.name ? made.summary.name : text}”`, '', staysPut ? openCollectionAct(made && made.summary) : null);
                if (closed && gen === navGen && state.view === 'playlists') render();
              },
            });
            closed = true;
            if (!r || !made || gen !== navGen || state.view !== 'playlists') return;
            if (made.summary && made.summary.id) setView('playlist', made.summary.id);
            else render();
          };
          const createFromQueue = async () => {
            const gen = navGen;
            const summary = await saveQueueNamed(state.zone, {
              verb: 'Created',
              refresh: false,
              open: (closedNow) => closedNow || gen !== navGen || state.view !== 'playlists',
              saved: (made, closedNow) => { if (closedNow && gen === navGen && state.view === 'playlists') render(); },
            });
            if (!summary || gen !== navGen || state.view !== 'playlists') return;
            if (summary.id) setView('playlist', summary.id);
            else render();
          };
          const openSharedLink = async () => {
            const gen = navGen;
            let target = null;
            const r = await choiceDialog({
              title: 'Open shared collection',
              field: { label: 'Pubky link or key', placeholder: 'pubky://… or o3ftkuxj…', required: true },
              choices: [{ label: 'Open', value: 'open', primary: true }],
              onPick: async ({ text, focusField }) => {
                if (!text) { focusField(); return false; }
                target = await api('GET', `/shared/resolve?link=${encodeURIComponent(text)}`);
              },
            });
            if (!r || !target || gen !== navGen || state.view !== 'playlists') return;
            // A person's key or profile link opens their page, as in Search: it lists what they share, too
            if (!target.id && (offers('pubky') || phoneMode())) setView('person', target.user);
            else setView('shared', target.id ? { user: target.user, id: target.id } : { user: target.user });
          };
          const plNew = $('#plnew');
          if (plNew) plNew.onclick = (e) => showMenu(e.currentTarget, [
            { label: 'Empty collection…', icon: 'playlist', run: createEmpty },
            ...(hasCollections ? [
              { label: 'From tags…', icon: 'tag', run: () => setView('smart-edit', 'new') },
              { label: 'From the queue…', icon: 'queue', run: createFromQueue },
            ] : []),
            ...(!mine && (!phoneMode() || offers('library')) ? [{ label: 'Import M3U, CSV or Roon…', icon: 'upload', run: () => $('#plimport')?.click() }] : []),
            { label: 'Open shared link…', icon: 'external', run: openSharedLink },
          ]);
          bindPlaylistFile($('#plimport'), 'plimportout');
          $$('[data-pl]', main).forEach((el) => { const open = () => setView('playlist', el.dataset.pl); el.onclick = (e) => { if (!e.target.closest('[data-plplay]')) open(); }; keyAct(el, open); });
          $$('[data-plplay]', main).forEach((b) => { b.onclick = (e) => { e.stopPropagation(); return playPlaylist(b.dataset.plplay); }; keyAct(b); });
          const followedFocusOf = (box) => {
            const a = box && document.activeElement;
            if (!box || !a || !box.contains(a)) return null;
            if (a.matches('#flretry')) return { kind: 'retry' };
            const el = a.closest('[data-funfollow], [data-fplay], [data-followed]');
            if (!el) return null;
            const kind = el.matches('[data-funfollow]') ? 'unfollow' : el.matches('[data-fplay]') ? 'play' : 'tile';
            const link = el.dataset.link || el.closest('[data-link]')?.dataset.link || null;
            return { link, kind };
          };
          const renderFollowed = (list, err, hadFocus = null) => {
            const box = $('#plfollowedBox', main);
            if (!box || navGen !== plNavGen || state.view !== 'playlists') return;
            const colHead = $('#plcolhead', main);
            if (colHead) colHead.innerHTML = !mine || (list && list.length) ? '<div class="section-head"><h3>Your collections</h3></div>' : '';
            if (err) {
              delete box.dataset.drawn;
              box.innerHTML = `<section class="section"><div class="section-head"><h3>Following</h3></div><div class="notice warn small retry" role="status">${esc(err.message)} <button type="button" class="btn sm again" id="flretry">Try again</button></div></section>`;
              const rt = $('#flretry', box);
              if (rt) {
                rt.onclick = () => loadFollowed(true, document.activeElement === rt ? { kind: 'retry' } : null);
                if (hadFocus && hadFocus.kind === 'retry' && lostFocus()) rt.focus({ preventScroll: true });
              }
              return;
            }
            if ((!list || !list.length) && !(state.followedUnchecked > 0)) {
              delete box.dataset.drawn;
              box.innerHTML = '';
              if (hadFocus != null && lostFocus()) { const to = $('#plnew', main); if (to) to.focus({ preventScroll: true }); }
              return;
            }
            box.dataset.drawn = JSON.stringify({ list: list || [], unchecked: state.followedUnchecked || 0 });
            box.innerHTML = `<section class="section"><div class="section-head"><h3>Following</h3>${list && list.length ? `<span class="muted small">${list.length}</span>` : ''}${state.followedUnchecked > 0 ? `<span class="muted small">${list && list.length ? ' · ' : ''}${countOf(state.followedUnchecked, 'bookmarks')} couldn’t be checked yet</span>` : ''}</div>${list && list.length ? `<div class="grid" id="plfollowed">${list.map(folTile).join('')}</div>` : ''}</section>`;
            if (hadFocus != null && lostFocus()) {
              let to = null;
              if (list && list.length) {
                const j = hadFocus.link ? list.findIndex((x) => x.link === hadFocus.link) : -1;
                if (j >= 0) {
                  const sel = hadFocus.kind === 'unfollow' ? `[data-funfollow="${j}"]` : hadFocus.kind === 'play' ? `[data-fplay="${j}"]` : `[data-followed="${j}"]`;
                  to = $(sel, box) || $(`[data-followed="${j}"]`, box);
                }
                if (!to) to = $('[data-followed="0"]', box);
              }
              if (!to) to = $('#plnew', main);
              if (to) to.focus({ preventScroll: true });
            }
            fillAuthorNames(box);
            $$('[data-followed]', box).forEach((el) => { const f = list[Number(el.dataset.followed)]; const open = () => setView('shared', { user: f.user, id: f.id }); el.onclick = (e) => { if (!e.target.closest('[data-fplay], [data-funfollow]')) open(); }; keyAct(el, open); });
            $$('[data-fplay]', box).forEach((b) => {
              b.onclick = (e) => {
                e.stopPropagation();
                const f = list[Number(b.dataset.fplay)];
                if (f) return playSharedCollection({ user: f.user, id: f.id }, { title: f.name }, b);
              };
              keyAct(b);
            });
            const unfollowJobs = state.unfollowJobs || (state.unfollowJobs = new Map());
            $$('[data-funfollow]', box).forEach((b) => {
              b.onclick = (e) => {
                e.stopPropagation();
                const idx = Number(b.dataset.funfollow); const f = list[idx];
                const link = f && f.link;
                if (!link) return;
                const sel = `[data-funfollow][data-link="${CSS.escape(link)}"]`;
                const had = document.activeElement === b;
                const cur = unfollowJobs.get(link);
                if (cur && cur.p) return cur.p;
                const act = watchAct(had, sel);
                return trackBusyJob(unfollowJobs, link, sel, { type: 'redrawn' }, async () => {
                  try {
                    await api('DELETE', `/bookmarks?uri=${encodeURIComponent(link)}`);
                    state.followedGen = (state.followedGen || 0) + 1;
                    state.followedReq = null;
                    const curList = Array.isArray(state.followedCache) ? state.followedCache : list;
                    const liveIdx = curList.findIndex((x) => x.link === link);
                    const useIdx = liveIdx >= 0 ? liveIdx : idx;
                    const next = curList.filter((x) => x.link !== link);
                    state.followedCache = next;
                    homeCache.clear();
                    toast(`Unfollowed “${f.name || 'collection'}”`);
                    const nextItem = next[Math.min(useIdx, Math.max(0, next.length - 1))];
                    const liveBox = $('#plfollowedBox', main);
                    const curFocus = followedFocusOf(liveBox);
                    const nextFocus = curFocus
                      ? (curFocus.link === link ? { link: (nextItem && nextItem.link) || null, kind: 'tile' } : curFocus)
                      : (navGen === plNavGen && had && !act.acted() ? { link: (nextItem && nextItem.link) || null, kind: 'tile' } : null);
                    if (navGen === plNavGen && state.view === 'playlists') renderFollowed(next, null, nextFocus);
                    else if (state.view === 'playlists') {
                      if (state.plFollow && state.plFollow.gen === navGen) state.plFollow.draw(next, nextFocus);
                      else render();
                    }
                  } catch (er) {
                    toast(er.message, 'error');
                    if (navGen === plNavGen && had && !act.acted() && lostFocus()) {
                      const nb = $(sel, main) || (b.isConnected ? b : null);
                      if (nb) nb.focus({ preventScroll: true });
                    }
                  } finally {
                    act.stop();
                  }
                });
              };
            });
            reapplyBusyJobs(box, unfollowJobs);
          };
          state.plFollow = { gen: plNavGen, draw: (rows, nextFocus) => renderFollowed(rows, null, nextFocus) };
          const loadFollowed = async (fresh, hadFocus = null) => {
            const box = $('#plfollowedBox', main);
            if (fresh) {
              state.followedCache = null;
              state.followedUnchecked = 0;
              state.followedReq = null;
              state.followedGen = (state.followedGen || 0) + 1;
            }
            if (box && !fresh && !Array.isArray(state.followedCache)) {
              delete box.dataset.drawn;
              box.innerHTML = '<section class="section"><div class="section-head"><h3>Following</h3></div><p class="muted small" id="flloading">Checking following…</p></section>';
            }
            const reqGen = state.followedGen || 0;
            try {
              let req = state.followedReq;
              if (!req) {
                let unchecked = 0;
                // Do not bind to the current page's abort signal so navigating away and returning
                // never strands a never-settling promise in `state.followedReq` (`e M1`, `e low 3`).
                req = api('GET', fresh ? '/shared/following?fresh=1' : '/shared/following', undefined, {
                  signal: null,
                  onHeaders: (hdr) => { unchecked = Number(hdr.get('x-unchecked-bookmarks')) || 0; },
                }).then((rows) => ({ rows, unchecked })).finally(() => { if (state.followedReq === req) state.followedReq = null; });
                state.followedReq = req;
              }
              const res = await req;
              if (reqGen !== (state.followedGen || 0)) {
                if (!stale()) loadFollowed(false, hadFocus);
                return;
              }
              state.followedCache = res.rows;
              state.followedUnchecked = res.unchecked;
              if (stale()) return;
              const nextSig = JSON.stringify({ list: res.rows || [], unchecked: res.unchecked || 0 });
              if (hadFocus == null && box && box.dataset.drawn === nextSig) return;
              const focused = hadFocus || followedFocusOf(box);
              const placeFol = box && box.children.length ? keepPlace() : null;
              renderFollowed(res.rows, null, focused);
              if (placeFol) placeFol();
            } catch (err) {
              if (reqGen !== (state.followedGen || 0) || stale()) return;
              if (!Array.isArray(state.followedCache)) renderFollowed(null, err, hadFocus);
            }
          };
          if (cachedFol || state.followedUnchecked > 0) {
            renderFollowed(cachedFol || [], null);
            loadFollowed(false);
          } else loadFollowed(false);
          $$('[data-smart]', main).forEach((el) => { const open = () => setView('smart', el.dataset.smart); el.onclick = (e) => { if (!e.target.closest('[data-splay]')) open(); }; keyAct(el, open); });
          $$('[data-splay]', main).forEach((b) => {
            b.onclick = (e) => {
              e.stopPropagation();
              const sid = b.dataset.splay;
              return readAndPlay('Smart collection', (signal) => api('GET', `/smart/${encodeURIComponent(sid)}/tracks`, undefined, { signal }), async (d, ask, turn, gen, libGen) => {
                const songs = (typeof smartSongsOf === 'function' ? smartSongsOf(d, libGen) : []).filter((t) => !t.unavailable && (t.track_id != null || t.uri));
                if (!songs.length) { toast('Nothing here plays on your services', 'error'); return false; }
                return playSongs(songs, 0, 'replace', null, b, undefined, { shuffle: false, ask, turn, gen });
              });
            };
            keyAct(b);
          });
          state.drawnPage = 'playlists'; if (place) place();
          typed.forEach((t) => { const el = document.getElementById(t.id); if (el && document.activeElement === el) { try { el.setSelectionRange(...t.sel); } catch { /* no caret */ } } });
          break;
        }
        case 'person': {
          // A person on Pubky: their own profile.json (via Nexus), the music they tag, what they share
          const gen = state.pageGen = (state.pageGen || 0) + 1;
          const pid = state.viewArg;
          const live = () => gen === state.pageGen && state.view === 'person' && state.viewArg === pid;
          const pageKey = `person:${pid}`; const again = redrawing(pageKey);
          if (!again) loading();
          // (the keyboard may have gone on to another control of the page meanwhile: that one goes too)
          const [backView, backName] = homeFallback();
          const inPage = () => main.contains(document.activeElement) && document.activeElement !== main;
          const had = inPage(); const act = watchAct(had);
          // Their homeserver may not answer: said as such, with Try again, not as "no shared collections"
          const readShared = async () => {
            let err = null; let partial = false;
            const list = await api('GET', `/shared/${pid}/playlists`, undefined, { onHeaders: (h) => { partial = h.get('x-partial') === '1'; } }).catch((e) => { err = e.message; return []; });
            return { list, err, partial };
          };
          const shP = readShared();
          let pg; try { pg = await api('GET', `/profiles/${pid}`); } catch (e) { act.stop(); if (!live()) return; const still = inPage(); state.drawnPage = null; if (state.placeHold) state.placeHold(); main.innerHTML = backBtn(backView, backName) + failedHtml(e); if ((still || (had && !act.acted())) && lostFocus()) { const to = $('[data-failed] [data-retry]', main) || $('[data-back]', main); if (to) to.focus({ preventScroll: true }); } break; }
          act.stop();
          if (!live()) return;
          const sh = await shP;
          if (!live()) return;
          let curPg = pg;
          state.itemTitle = pg.name;
          const links = (pg.links || []).map((l) => { const u = /^https?:\/\//i.test(l.url || '') ? webUrl(l.url) : ''; return u ? `<a class="chip" href="${esc(u)}" target="_blank" rel="noopener">${icon('external')} ${esc(l.title || l.url.replace(/^https?:\/\//, ''))}</a>` : ''; }).join('');
          const profUrl = webUrl(pg.profile_url);
          const tagged = pg.tagged || [];
          const taggedTarget = (h) => {
            const shared = sharedOf(h);
            if (shared) return { view: 'shared', arg: shared };
            const kind = h.kind === 'artist' ? 'artist' : h.kind === 'album' ? 'album' : (!h.kind || h.kind === 'song' || h.kind === 'track') ? 'song' : null;
            const id = kind && (h.id || ((h.page || h.uri) && idOf(h.page || h.uri)));
            const u = h.page || h.uri || (kind && h.id && uriOf(kind, h.id)) || '';
            const inLib = h.track_id != null || /^lib-/.test(String(h.id || ''));
            if (kind && id && !phoneWebOnly(u, { inLib, kind })) return { view: 'item', arg: { kind, id } };
            return { url: u };
          };
          const taggedTargets = tagged.map(taggedTarget);
          // A song they tagged that has a page here is a song row, as on a tag page or in Search: ▶ plays it, its ⋯
          // queues it, tags it or adds it to a collection, without opening its page first. The rest (albums, artists,
          // collections, links, a song that only opens on the web) stay rows that open where they lead.
          // (a web address is its page, not something to stream: ▶ asks where it plays, as for any song known by its link)
          const taggedSong = (h) => {
            const t = taggedTarget(h); if (t.view !== 'item' || t.arg.kind !== 'song') return null;
            const web = /^https?:/i.test(h.uri || '');
            return { ...h, artist: h.subtitle || h.artist, id: t.arg.id, page: h.page || (web ? h.uri : null), uri: web ? null : h.uri };
          };
          // (on your own page the headings speak to you: "Collections you share", not "they share")
          // (`you` in the node's answer means its owner, whoever asks: a listener's own page is the one of their key)
          const mine = (page) => (isListener() ? String(state.me.key || '').replace(/^pubky/, '') === pid : !!(page && page.you));
          const sharedHtml = ({ list, err, partial }) => `<div class="section-head"><h3>Collections ${mine(curPg) ? 'you share' : 'they share'}</h3><span class="muted small">${list.length || ''}</span></div>${list.length ? sharedColTiles(list, pid, 'data-pshared') : err ? `<div class="notice warn small retry" role="status">${esc(err)} <button type="button" class="btn sm again" id="pshretry">Try again</button></div>` : '<p class="muted small">No shared collections.</p>'}${partial ? `<p class="muted small" role="status">${esc(SHARED_PARTIAL)}</p>` : ''}`;
          const place = again ? keepPlace() : null;
          // known: false: the node found no profile for this key (not on Nexus, none read from their
          // homeserver, or neither answered); its counts are the node's zeros, so it says so instead
          const taggedThumb = (h) => {
            if (h.image) return `<span class="thumbwrap">${rowMono(h.title, false, h.kind === 'artist')}<img class="thumb${h.kind === 'artist' ? ' round' : ''}" src="${esc(imgSrc(h.image))}" alt="" loading="lazy" data-err="remove"></span>`;
            if (h.kind === 'playlist' || h.kind === 'Collection') return `<div class="avatar" style="background:hsl(${hue(h.title || '')} 35% 28%)">${icon('playlist')}</div>`;
            if (h.kind === 'other') return `<div class="avatar" style="background:hsl(${hue(h.title || h.page || h.uri || '')} 35% 28%)">${icon('compass')}</div>`;
            return `<span class="thumbwrap">${rowMono(h.title || 'M', false, h.kind === 'artist')}</span>`;
          };
          const taggedHtml = (page) => {
            const list = page.tagged || [];
            if (list.length) {
              const songs = list.map(taggedSong).filter(Boolean);
              const rest = list.map((h, k) => [h, k]).filter(([h]) => !taggedSong(h));
              return `<div class="section-head"><h3>Recently tagged</h3></div>${songs.length ? songRows(songs, { showAlbum: true, numbers: 'index' }) : ''}${rest.length ? `<div class="list">${rest.map(([h, k]) => { const t = taggedTarget(h); const ext = !t.view; return `<div class="list-row clickable" data-ptagged="${k}" tabindex="0" role="${ext && webUrl(t.url) ? 'link' : 'button'}">${taggedThumb(h)}<div class="grow"><div class="name">${esc(h.title)}</div><div class="sub">${esc([{ song: 'Song', track: 'Song', album: 'Album', artist: 'Artist', playlist: 'Collection', Collection: 'Collection', podcast: 'Podcast', concert: 'Concert', other: 'Link' }[h.kind] || h.kind, h.subtitle].filter(Boolean).join(' · '))}</div></div>${ext && webUrl(t.url) ? icon('external') : ''}</div>`; }).join('')}</div>` : ''}`;
            }
            if (page.tagged_error) {
              const noContact = /contact|settings/i.test(page.tagged_error);
              const errLine = noContact
                ? esc(page.tagged_error)
                : `<span title="${esc(page.tagged_error)}">${isBusyError(page.tagged_error) ? 'Pubky is busy. Wait a minute.' : 'Pubky did not answer.'}</span> <button type="button" class="btn sm again" id="ptagretry">Try again</button>`;
              return `<div class="section-head"><h3>Recently tagged</h3></div><div class="notice warn small retry" role="status">${errLine}</div>`;
            }
            return '<div class="section-head"><h3>Recently tagged</h3></div><p class="muted small">Nothing tagged on Pubky yet.</p>';
          };
          const followAreaHtml = (page) => {
            const noContact = /contact|settings/i.test(page.tagged_error || '');
            const hideFollowNote = !state.pubkyUser && noContact; // (not known yet: drawn again once it is)
            const pUrl = webUrl(page.profile_url || curPg.profile_url);
            return `<div class="actions" style="margin-top:12px">${page.you || !can('owner_music') ? '' : `<button class="btn ${page.follow_known !== false && page.following ? '' : 'primary'}" id="pfollow" aria-pressed="${page.follow_known !== false && !!page.following}">${page.follow_known !== false && page.following ? `${icon('check')} Following` : `${icon('plus')} Follow`}</button>`}${pUrl ? `<a class="btn ghost" id="ppubky" href="${esc(pUrl)}" target="_blank" rel="noopener" aria-label="Profile on pubky.app">${icon('external')} <span><span class="p-long">Profile on </span>pubky.app</span></a>` : ''}</div>${!page.you && can('owner_music') && page.follow_known === false && !hideFollowNote ? '<p class="muted small" id="pfollowNote" role="status">Could not check whether you follow them. <button type="button" class="btn sm again" id="pfollowRetry">Try again</button></p>' : ''}`;
          };
          // A section with nothing in it is left out, so a person who shares and tags nothing yet gets one
          // line, not three headings each over its own "none" (one with an error or a Try again stays)
          const NOTHING_HERE = 'Nothing shared or tagged on Pubky yet.';
          const noShared = (s) => !s.list.length && !s.err && !s.partial;
          const personTagsHtml = (page) => {
            const tags = dedupeTagCounts(page.tags);
            return tags.length
              ? `<div class="chips">${tags.map(([l, c]) => tagChip(l, { count: c, attrs: `data-ptag="${esc(l)}"`, title: `#${l} · ${c}` })).join('')}</div>`
              : page.tagged_error
                ? `<p class="muted small">Could not load ${mine(page) ? 'your' : 'their'} tags from Pubky.</p>`
                : `<p class="muted small">No music tags from ${mine(page) ? 'you' : 'them'} on Pubky yet.</p>`;
          };
          // No "public on Pubky" note by the heading: the whole page is on Pubky (the hero says so), and
          // the Tag dialog says tags are public when you add one
          const tagsSecHtml = (page) => `<div class="section-head"><h3>Tags ${mine(page) ? 'you use' : 'they use'}</h3></div>${personTagsHtml(page)}`;
          const noTags = (page) => !dedupeTagCounts(page.tags).length && !page.tagged_error;
          const noTagged = (page) => !(page.tagged || []).length && !page.tagged_error;
          // (a key with no profile already says so in the hero: no second line under it)
          const nothingHere = (s, page) => page.known !== false && noShared(s) && noTags(page) && noTagged(page);
          let drawTagsSec = () => {};
          const applyPersonRetry = async (next) => {
            if (!next) return false;
            const hasProfile = curPg.known !== false;
            const poorerHero = (next.known === false && hasProfile)
              || (next.follow_known === false && hasProfile && (
                (!next.avatar && !!curPg.avatar)
                || (Number(next.followers || 0) === 0 && Number(curPg.followers || 0) > 0)
                || (Number(next.following_count || 0) === 0 && Number(curPg.following_count || 0) > 0)
                || (!next.bio && !!curPg.bio)
              ));
            const betterHero = !poorerHero && (
              (curPg.known === false && next.known !== false)
              || (next.name && next.name !== curPg.name)
              || ((next.avatar || null) !== (curPg.avatar || null))
              || Number(next.followers || 0) !== Number(curPg.followers || 0)
              || Number(next.following_count || 0) !== Number(curPg.following_count || 0)
            );
            if (betterHero) {
              await render();
              return true;
            }
            const tagUpdated = !next.tagged_error || !!curPg.tagged_error;
            if (tagUpdated) {
              curPg = { ...curPg, tags: next.tags || [], tagged: next.tagged || [], tagged_error: next.tagged_error };
            }
            if (next.follow_known !== false || curPg.follow_known === false) {
              curPg = { ...curPg, following: next.following, follow_known: next.follow_known, profile_url: next.profile_url || curPg.profile_url, name: next.name || curPg.name, you: next.you };
              drawFollowArea(curPg);
            }
            if (tagUpdated) {
              drawTagsSec(curPg);
            }
            return false;
          };
          const drawFollowArea = (page) => {
            const box = $('#pfollowArea', main);
            if (!box || !live()) return;
            if (state.pubkyUser === undefined && !page.you && can('owner_music') && page.follow_known === false && /contact|settings/i.test(page.tagged_error || '')) {
              pubkyKnown(() => !live()).then(() => { if (live() && curPg.follow_known === false) drawFollowArea(curPg); });
            }
            box.innerHTML = followAreaHtml(page);
            const fb = $('#pfollow', box);
            if (fb) fb.onclick = async () => {
              const on = fb.getAttribute('aria-pressed') !== 'true';
              const who = curPg.name || pg.name || shortKey(pid);
              try { await api(on ? 'PUT' : 'DELETE', `/profiles/${pid}/follow`); profileCache.delete(pid); homeCache.clear(); toast(on ? `Following ${who}` : `Not following ${who} any more`); if (state.view === 'person' && state.viewArg === pid) await render(); } catch (e) { toast(e.message, 'error'); }
            };
            const fr = $('#pfollowRetry', box);
            if (fr) fr.onclick = async () => {
              const had = box.contains(document.activeElement);
              const act = had ? trackAct() : null;
              let next;
              try { next = await api('GET', `/profiles/${pid}`); } catch { /* stay unknown */ } finally { if (act) act.stop(); }
              if (!live() || !box.isConnected) return;
              const rerendered = next ? await applyPersonRetry(next) : false;
              if (had && !(act && act.acted()) && lostFocus()) {
                const to = $('#pfollowRetry', main) || $('#pfollow', main) || (rerendered ? $('[data-back]', main) : null);
                if (to) to.focus({ preventScroll: true });
              }
            };
          };
          main.innerHTML = backBtn(backView, backName)
            + `<div class="hero person"><div class="art ${pg.avatar ? 'round' : 'placeholder'} monogram" style="background:linear-gradient(135deg, hsl(${hue(pid)} 35% 34%), hsl(${hue(pid)} 35% 20%));border-radius:50%" aria-hidden="true"><span>${esc(initials(pg.name))}</span>${pg.avatar ? heroImg(pg.avatar, true) : ''}</div><div><div class="eyebrow">${['Person on Pubky', mine(pg) ? 'you' : '', pg.followed_by && !mine(pg) ? 'follows you' : ''].filter(Boolean).join(' · ')}</div><h1>${esc(pg.name)}</h1><p class="sub">${keyHtml(pid)}</p>${pg.status ? `<p class="muted">${esc(pg.status)}</p>` : ''}${pg.bio ? `<p class="blurb">${esc(pg.bio)}</p>` : ''}
              <div id="pfollowArea">${followAreaHtml(pg)}</div>
              ${links ? `<div class="chips" style="margin-top:10px">${links}</div>` : ''}${pg.known === false ? '<p class="muted small">No Pubky profile found.</p>' : `<p class="muted small">${countOf(pg.followers || 0, 'followers')} · ${pg.following_count || 0} following</p>`}</div></div>`
            + (nothingHere(sh, pg) ? `<p class="muted" id="pnothing">${esc(NOTHING_HERE)}</p>` : '')
            + `<section class="section" id="pshared"${noShared(sh) ? ' hidden' : ''}>${sharedHtml(sh)}</section>`
            + `<section class="section" id="ptags"${noTags(pg) ? ' hidden' : ''}>${tagsSecHtml(pg)}</section>`
            + `<section class="section" id="ptaggedSec"${noTagged(pg) ? ' hidden' : ''}>${taggedHtml(pg)}</section>`;
          $('[data-back]', main).onclick = () => goBack(backView);
          const bindTagsAndTagged = (page) => {
            const list = page.tagged || [];
            $$('[data-ptag]', main).forEach((b) => b.onclick = () => setView('discover', { tag: b.dataset.ptag }));
            const tSongs = list.map(taggedSong).filter(Boolean);
            const tSec = $('#ptaggedSec', main);
            if (tSec && tSongs.length) { bindSongRows(tSec, tSongs, {}); if (tSongs.length > 1 || (selOn() && selOn().where === 'ptaggedSec')) enableSelect(tSec, tSongs); }
            $$('[data-ptagged]', main).forEach((r) => { const open = () => { const h = list[Number(r.dataset.ptagged)]; const t = taggedTarget(h); if (t.view) setView(t.view, t.arg); else openWebOrTell(t.url); }; r.onclick = open; keyAct(r, open); });
            const tagRetry = $('#ptagretry', main);
            if (tagRetry) tagRetry.onclick = async () => {
              const sec = $('#ptaggedSec', main);
              const had = sec && sec.contains(document.activeElement);
              const act = had ? trackAct() : null;
              let next; let retryErr = null;
              try { next = await api('GET', `/profiles/${pid}`); } catch (e) { retryErr = e.message; } finally { if (act) act.stop(); }
              if (!live() || !sec || !sec.isConnected) return;
              if (next) {
                const rerendered = await applyPersonRetry(next);
                if (had && !(act && act.acted()) && lostFocus()) {
                  const secNow = $('#ptaggedSec', main);
                  const b = next.tagged_error && secNow && $('#ptagretry', secNow);
                  if (b) b.focus({ preventScroll: true });
                  else if (secNow) {
                    const mark = !secNow.hasAttribute('tabindex');
                    const unmark = () => { secNow.removeAttribute('tabindex'); delete secNow.dataset.navfocus; };
                    if (mark) { secNow.setAttribute('tabindex', '-1'); secNow.dataset.navfocus = ''; secNow.addEventListener('blur', unmark, { once: true }); }
                    secNow.focus({ preventScroll: true });
                    if (mark && document.activeElement !== secNow) { secNow.removeEventListener('blur', unmark); unmark(); }
                  } else if (rerendered) {
                    const back = $('[data-back]', main); if (back) back.focus({ preventScroll: true });
                  }
                }
                return;
              }
              curPg = { ...curPg, tagged: [], tagged_error: retryErr || 'Pubky did not answer.' };
              drawTagsSec(curPg);
              if (had && !(act && act.acted()) && lostFocus()) {
                const b = $('#ptagretry', sec);
                if (b) b.focus({ preventScroll: true });
              }
            };
          };
          drawTagsSec = (page) => {
            const tagsSec = $('#ptags', main);
            // (drawn again with something in it, a section left out comes back and the one line goes;
            // one on screen stays, so the keyboard on it isn't lost)
            const showIf = (el, empty) => { if (el && el.hidden && !empty) el.hidden = false; };
            showIf(tagsSec, noTags(page)); showIf($('#ptaggedSec', main), noTagged(page));
            const none = $('#pnothing', main); if (none && !(noTags(page) && noTagged(page))) none.remove();
            if (tagsSec) tagsSec.innerHTML = tagsSecHtml(page);
            const sec = $('#ptaggedSec', main);
            if (sec) {
              sec.innerHTML = taggedHtml(page);
              bindTagsAndTagged(page);
            }
          };
          bindTagsAndTagged(pg);
          const trackAct = () => {
            let acted = false; const ctl = new AbortController();
            const mark = (e) => { if (e.repeat) return; acted = true; ctl.abort(); }; // (a key still held is not a new press)
            for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, mark, { capture: true, passive: true, signal: ctl.signal });
            return { acted: () => acted, stop: () => ctl.abort() };
          };
          const bindShared = (sec) => {
            bindSharedColTiles(sec, pid, 'data-pshared');
            const retry = $('#pshretry', sec);
            if (retry) retry.onclick = async () => {
              const had = sec.contains(document.activeElement);
              const act = had ? trackAct() : null;
              let next;
              try { next = await readShared(); } finally { if (act) act.stop(); }
              if (!live() || !sec.isConnected) return;
              sec.innerHTML = sharedHtml(next);
              bindShared(sec);
              if (had && !(act && act.acted()) && lostFocus()) {
                const b = next.err && $('#pshretry', sec);
                if (b) b.focus({ preventScroll: true });
                else {
                  const mark = !sec.hasAttribute('tabindex');
                  const unmark = () => { sec.removeAttribute('tabindex'); delete sec.dataset.navfocus; };
                  if (mark) { sec.setAttribute('tabindex', '-1'); sec.dataset.navfocus = ''; sec.addEventListener('blur', unmark, { once: true }); }
                  sec.focus({ preventScroll: true });
                  if (mark && document.activeElement !== sec) { sec.removeEventListener('blur', unmark); unmark(); }
                }
              }
            };
          };
          bindShared($('#pshared', main));
          drawFollowArea(pg);
          state.drawnPage = pageKey; if (place) place();
          break;
        }
        case 'shared': {
          // Someone's shared playlists, or one of them: read-only here; "Duplicate" makes it yours
          // (shown to who may save one: can('owner_music'), as Follow on a person's page).
          const had = main.contains(document.activeElement) && document.activeElement !== main;
          const act = watchAct(had);
          loading();
          const gen = state.pageGen = (state.pageGen || 0) + 1;
          const a = state.viewArg || {}; const who = authorName(a.user);
          const live = () => gen === state.pageGen && state.view === 'shared' && state.viewArg && state.viewArg.user === a.user && (state.viewArg.id || null) === (a.id || null);
          if (!a.id) {
            let list; let partial = false; try { list = await api('GET', `/shared/${a.user}/playlists`, undefined, { onHeaders: (h) => { partial = h.get('x-partial') === '1'; } }); } catch (e) { if (!live()) { act.stop(); return; } main.innerHTML = backBtn('playlists', 'Collections') + failedHtml(e); act.stop(); break; }
            if (!live()) { act.stop(); return; }
            act.stop();
            state.itemTitle = `Shared by ${who}`;
            const headCount = list.length ? `<span class="count">${esc(fmtCount(list.length))}</span>` : '';
            // Their name opens their page (profile, tags, the same collections), as the shared collection's #shauthor does
            const byWho = /^[a-z0-9]{52}$/.test(a.user || '') ? `<a class="lnk" id="shlistauthor" href="/person/${esc(a.user)}" title="Open profile">${authorKey(a.user)}</a>` : authorKey(a.user);
            main.innerHTML = backBtn('playlists', 'Collections') + libNav() + `<div class="page-head"><h2>Shared by <span class="nowrap">${byWho}</span>${headCount}</h2><div class="actions"></div></div>` + (partial ? `<p class="muted small" role="status">${esc(SHARED_PARTIAL)}</p>` : '') + (list.length ? sharedColTiles(list, a.user, 'data-shpl') : emptyState('playlist', 'Nothing shared yet', 'This person has no shared collections on Pubky.'));
            bindSharedColTiles(main, a.user, 'data-shpl');
            const by = $('#shlistauthor', main); if (by) by.onclick = inAppClick(() => setView('person', a.user));
            fillAuthorNames($('.page-head', main)).then(() => {
              const n = $('.page-head [data-pkey]', main);
              if (n && live()) { state.itemTitle = `Shared by ${n.textContent}`; pageTitle(); }
            });
            break;
          }
          const canFollow = offers('bookmarks') && !signedOut() && !accountForgotten;
          const bmP = canFollow ? api('GET', '/bookmarks').catch((err) => ({ _err: err })) : Promise.resolve(null);
          let sp; try { sp = await api('GET', `/shared/${a.user}/playlists/${a.id}`); } catch (e) {
            if (!live()) { act.stop(); return; }
            // A link pasted into search that names a post but no playlist (a comment, an ordinary post,
            // or one in a form this node can't read: 422): searched as text, as any other text, in this
            // page's place (Back goes where search was opened from). A playlist gone or a homeserver that
            // doesn't answer still says so here. (the box changed meanwhile: its own text decides; emptied
            // on a phone, the Search tab's empty page, as emptying it there gives)
            if (e.status === 422) noPlaylist(a);
            if (a.q && e.status === 422) {
              const sb = $('#search'); const typed = sb && document.activeElement === sb ? sb.value.trim() : a.q;
              if (typed === a.q) {
                if (sb) sb.value = a.q;
                // (opened over a search with a query, the entry before: Back to it, which then takes this search, searchOver)
                const cur = history.state;
                // (one opened in that search's place, here, takes its search in its own entry: that Back would leave a search behind it)
                if (!a.here && navDepth > 0 && cur && cur.v === 'shared' && !cur.transient && typeof cur.fromPath === 'string' && cur.fromPath.startsWith('/search?')) {
                  if (searchOver) { act.stop(); return; } // (another draw of this page already went Back)
                  // (this entry, left as Forward, keeps no search: Forward onto it says the post is no playlist, never Back again)
                  try { history.replaceState({ ...cur, arg: { user: a.user, id: a.id } }, '', location.pathname + location.search); } catch { /* sandboxed */ }
                  const over = { q: a.q, in: a.in || 'everywhere', depth: (cur.depth || 0) - 1 }; searchOver = over;
                  const ask = { at: Date.now() }; overBack = ask; history.back();
                  // (no Back came in 3 s, the history still on this entry: the box's text decides in this entry; the Back landing later is undone)
                  setTimeout(() => {
                    if (searchOver !== over) return; searchOver = null; if (overBack === ask) overDone();
                    if (state.view !== 'shared' || state.viewArg !== a || !history.state || history.state.v !== 'shared') return;
                    overDecide(over);
                  }, 3000);
                  act.stop();
                  return;
                }
                startSearch(a.q, a.in || 'everywhere'); setView('search', { q: a.q, in: a.in || 'everywhere' }, 'replace'); act.stop(); return;
              }
              if (!typed && shellMode() === 'phone') { setView('search', undefined, 'replace'); act.stop(); return; }
            }
            // One its owner deleted or made private again (an old link or bookmark) says so in words, not
            // "no shared playlist with that id", and offers no Try again: asking again can't bring it
            // back. A homeserver that doesn't answer keeps its Try again. Either way, if bookmarked,
            // offer Unfollow so a dead followed collection does not stay stuck.
            const shLink = a.user && a.id ? `pubky://${a.user.replace(/^pubky/, '')}/pub/social/v1/posts/${a.id}` : '';
            const unfollowBox = canFollow && shLink ? '<div class="actions" id="shunfollowBox" style="margin-top:12px"></div>' : '';
            main.innerHTML = backBtn('playlists', 'Collections') + (e && e.status === 404 ? `<div class="notice" role="status" data-gone>${SHARED_GONE}${unfollowBox}</div>` : e && e.status === 422 ? `<div class="notice" role="status" data-gone>${SHARED_NONE}${unfollowBox}</div>` : failedHtml(e) + unfollowBox);
            $('[data-back]', main).onclick = () => goBack('playlists');
            if (e && (e.status === 404 || e.status === 422) && had && !act.acted() && lostFocus()) {
              const back = $('[data-back]', main);
              if (back) back.focus({ preventScroll: true });
            }
            act.stop();
            const bindGoneBm = (p) => p.then((bm) => {
              if (!live()) return;
              const ubox = $('#shunfollowBox', main);
              if (!ubox) return;
              if (bm && bm._err) {
                ubox.innerHTML = '<span class="muted small">Unfollow unavailable</span> <button type="button" class="btn sm again" id="shunfollowRetry">Try again</button>';
                const rt = $('#shunfollowRetry', ubox);
                if (rt) rt.onclick = () => {
                  const had = document.activeElement === rt;
                  const act = watchAct(had, rt);
                  return bindGoneBm(api('GET', '/bookmarks').catch((er) => ({ _err: er }))).then(() => {
                    if (had && !act.acted() && live() && lostFocus()) {
                      const to = $('#shunfollowRetry', main) || $('#shunfollow', main) || $('[data-back]', main);
                      if (to) to.focus({ preventScroll: true });
                    }
                  }).finally(() => act.stop());
                };
                return;
              }
              const isBm = !!(bm && shLink && (bm.posts || []).includes(shLink));
              if (!isBm) { ubox.remove(); return; }
              ubox.innerHTML = '<button type="button" class="btn" id="shunfollow">Unfollow</button>';
              const shu = $('#shunfollow', ubox);
              if (shu) shu.onclick = async () => {
                const had = document.activeElement === shu;
                try {
                  await api('DELETE', `/bookmarks?uri=${encodeURIComponent(shLink)}`);
                  state.followedGen = (state.followedGen || 0) + 1;
                  state.followedReq = null;
                  state.followedCache = Array.isArray(state.followedCache) ? state.followedCache.filter((x) => x.link !== shLink) : null;
                  homeCache.clear();
                  toast('Unfollowed collection');
                  // (left for Collections meanwhile: its Following list was drawn before this was done)
                  if (!live()) { if (state.view === 'playlists') render(); return; }
                  ubox.remove();
                  if (had && lostFocus()) { const back = $('[data-back]', main); if (back) back.focus({ preventScroll: true }); }
                } catch (er) { toast(er.message, 'error'); }
              };
            });
            if (canFollow && shLink) bindGoneBm(bmP);
            break;
          }
          if (!live()) { act.stop(); return; }
          act.stop();
          state.itemTitle = sp.summary.name;
          let shCurSp = sp;
          const shHasSongs = (sp.entries || []).some((e) => !e || (e.kind !== 'link' && e.kind !== 'post'));
          let shPfDone = !phoneMode() || !shHasSongs;
          const chip = (t) => t.unavailable ? `<span class="chip srcchip none" title="${esc(t.unavailable)}">${icon('close')}<span>Unavailable</span></span>` : t.plays ? `<span class="chip srcchip${t.pinned ? ' pinned' : ''}" title="${esc(t.plays.label)}${t.pinned ? ' · the author’s pick' : ''}">${svcBadge(t.plays.service)}<span>${esc(srcName(t.plays.service))}</span>${t.pinned ? icon('pin') : ''}</span>` : '';
          const byAuthor = /^[a-z0-9]{52}$/.test(a.user || '') ? `<a class="lnk" id="shauthor" href="/person/${esc(a.user)}" title="Open profile">${authorKey(a.user)}</a>` : `<code>${esc(shortKey(a.user))}</code>`;
          const shTagsP = canTag() && sp.summary.link ? api('GET', `/tags?uri=${encodeURIComponent(sp.summary.link)}`).catch(() => null) : Promise.resolve(null);
          const shPlayTitle = (curSongs, songCount, pending) => (curSongs.some((t) => !t.unavailable && !t.card) || pending ? '' : `disabled title="${songCount ? 'None of these songs is on your services' : 'Nothing to play yet'}"`);
          let shPfP = Promise.resolve(null);
          const playSharedAt = (index, how, anchorEl, opts) => {
            const spinEl = anchorEl && anchorEl.matches && anchorEl.matches('[data-srow]') ? ($('[data-splay]', anchorEl) || anchorEl) : anchorEl;
            const wait = !shPfDone;
            const add = how === 'next' || how === 'end';
            const gen = (opts && opts.gen) ?? navGen;
            const playWith = (o) => {
              const cur = sharedSongs(shCurSp);
              const curPlayable = cur.filter((t) => !t.unavailable && !t.card);
              if (!curPlayable.length && (index == null || phoneMode())) {
                const hasSongs = cur.some((t) => !t.card);
                return toast(hasSongs ? 'None of these songs is on your services' : 'Nothing to play yet', 'error');
              }
              return index != null
                ? playSongs(cur.filter((t) => !t.card), index, how || 'replace', null, anchorEl, undefined, o)
                : playSongs(curPlayable, 0, 'replace', null, anchorEl, undefined, o);
            };
            if (!wait) return playWith({ ...(opts || {}), gen });
            return busy(spinEl, () => takeTurn({ ...(opts || {}), how, gen }, async (o) => {
              await shPfP;
              if (!add && overtaken(o.ask)) return false;
              return playWith(o);
            }));
          };
          const playSharedRow = (_list, idx, how, _pf, anchorEl, _fb, opts) => playSharedAt(idx, how, anchorEl, opts);
          const songs0 = sharedSongs(shCurSp);
          const playable0 = songs0.filter((t) => !t.unavailable && !t.card);
          const songCount0 = songs0.filter((t) => !t.card).length; const linkCount0 = songs0.length - songCount0;
          main.innerHTML = backBtn('playlists', 'Collections') + `<div class="hero">${mosaic((shCurSp.play_from.items || []).map((r) => r.image), sp.summary.name)}<div><div class="eyebrow">Shared collection · by ${byAuthor}</div><h1>${esc(sp.summary.name)}</h1><p class="sub" id="shsub">${countOf(songCount0, 'songs')}${linkCount0 ? ` · ${countOf(linkCount0, 'links')}` : ''} · ${playable0.length} play here</p>
              <div class="actions" style="margin-top:12px"><button class="btn primary" id="shplay" ${shPlayTitle(songs0, songCount0, !shPfDone)}>${icon('play')} Play</button>${canFollow ? `<button class="btn" id="shfollow" disabled style="visibility:hidden">${icon('plus')} Follow</button>` : ''}${can('owner_music') ? `<button class="btn hero-act" id="shcopy" aria-label="Duplicate" title="Duplicate to your collections">${icon('copy')}<span class="lbl"> Duplicate</span></button>` : ''}${sp.summary.link ? `<button class="btn ghost hero-act" id="shlink" aria-label="Copy link" title="Copy the pubky:// link">${icon('upload')}<span class="lbl"> Copy link</span></button>` : ''}</div>${(canTag() || offers('home') || offers('discover')) && sp.summary.link ? '<div class="pl-tags" id="shtags"></div>' : ''}</div></div>`
            + `<section class="section" id="shsongs"><div class="section-head"><h3>Songs</h3></div>${songs0.length ? songRows(songs0, { numbers: 'index', rowClass: (t) => (t.unavailable ? 'unavail' : ''), extra: (t) => chip(t) }) : emptyState('playlist', 'This collection is empty', '')}</section>`
            + (sp.summary.description ? `<section class="section"><div class="section-head"><h3>About</h3></div><p>${esc(sp.summary.description)}</p></section>` : '');
          bindSongRows($('#shsongs'), songs0, { play: playSharedRow });
          if (shPfDone) enableSelect($('#shsongs'), songs0); // (on a phone only once the names are in: the rows are drawn again then)
          $('#shplay').onclick = (e) => playSharedAt(null, 'replace', e.currentTarget);
          if (playable0.length || !shPfDone) stickyHead(sp.summary.name, (el) => playSharedAt(null, 'replace', el));
          const applySharedPf = (x) => {
            shPfDone = true;
            if (x && x.items) shCurSp = { ...sp, play_from: x };
            if (!live()) return;
            const pb = $('#shplay', main);
            const hadPlayFocus = !!(pb && document.activeElement === pb);
            const sec0 = $('#shsongs', main);
            const hadSongsFocus = !!(sec0 && sec0.contains(document.activeElement));
            const place = (hadSongsFocus || hadPlayFocus) ? keepPlace() : null;
            if (x && x.items) {
              const curSongs = sharedSongs(shCurSp);
              const curPlayable = curSongs.filter((t) => !t.unavailable && !t.card);
              const curSongCount = curSongs.filter((t) => !t.card).length;
              const curLinkCount = curSongs.length - curSongCount;
              const art = $('.hero .mosaic, .hero .pl-cover', main);
              if (art) art.outerHTML = mosaic((shCurSp.play_from.items || []).map((r) => r.image), sp.summary.name);
              const sub = $('#shsub', main);
              if (sub) sub.textContent = `${countOf(curSongCount, 'songs')}${curLinkCount ? ` · ${countOf(curLinkCount, 'links')}` : ''} · ${curPlayable.length} play here`;
              const sec = $('#shsongs', main);
              if (sec) {
                sec.innerHTML = `<div class="section-head"><h3>Songs</h3></div>${curSongs.length ? songRows(curSongs, { numbers: 'index', rowClass: (t) => (t.unavailable ? 'unavail' : ''), extra: (t) => chip(t) }) : emptyState('playlist', 'This collection is empty', '')}`;
                bindSongRows(sec, curSongs, { play: playSharedRow });
              }
            }
            enableSelect($('#shsongs', main), sharedSongs(shCurSp));
            if (pb) {
              const curSongs = sharedSongs(shCurSp);
              const curPlayable = curSongs.filter((t) => !t.unavailable && !t.card);
              const curSongCount = curSongs.filter((t) => !t.card).length;
              pb.disabled = !curPlayable.length;
              pb.title = curPlayable.length ? '' : (curSongCount ? 'None of these songs is on your services' : 'Nothing to play yet');
            }
            if (place) place();
            if (hadSongsFocus && lostFocus()) {
              const to = $('#shsongs [data-smore], #shsongs [data-splay], #shsongs [data-selstart]', main) || (pb && !pb.disabled ? pb : $('[data-back]', main));
              if (to) to.focus({ preventScroll: true });
            } else if (hadPlayFocus && lostFocus() && pb && pb.disabled) {
              const to = $('#shfollow:not([disabled]), #shcopy, #shlink, [data-back]', main);
              if (to) to.focus({ preventScroll: true });
            }
          };
          const pollSharedPending = (attempt) => {
            if (attempt >= 4 || !live()) return;
            const delayMs = [1500, 3000, 5000, 8000][attempt] || 8000;
            const sig = navCtl && navCtl.signal;
            const shBusy = () => selOn();
            const timer = setTimeout(async () => {
              await waitPollFree(live, shBusy, sig);
              if (!live()) return;
              const fresh = await api('GET', `/shared/${a.user}/playlists/${a.id}/play-from`, undefined, phoneMode() ? { signal: null } : {}).catch(() => null);
              if (!live() || !fresh || !fresh.items) return;
              await waitPollFree(live, shBusy, sig);
              if (!live()) return;
              applySharedPf(fresh);
              if (fresh.identity_pending) pollSharedPending(attempt + 1);
            }, delayMs);
            if (sig) sig.addEventListener('abort', () => clearTimeout(timer), { once: true });
          };
          if (!shPfDone) {
            const sig = navCtl && navCtl.signal;
            const shBusy = () => selOn();
            shPfP = api('GET', `/shared/${a.user}/playlists/${a.id}/play-from`, undefined, phoneMode() ? { signal: null } : {}).then(async (x) => {
              await waitPollFree(live, shBusy, sig);
              if (!live()) return x;
              applySharedPf(x);
              if (x && x.identity_pending) pollSharedPending(0);
              return x;
            }).catch(() => {
              shPfDone = true;
              if (!live()) return null;
              enableSelect($('#shsongs', main), songs0);
              const pb = $('#shplay', main);
              if (pb && !playable0.length) {
                pb.disabled = true;
                pb.title = songCount0 ? 'None of these songs is on your services' : 'Nothing to play yet';
              }
              return null;
            });
          } else if (shCurSp.play_from && shCurSp.play_from.identity_pending) {
            pollSharedPending(0);
          }
          // (no list kept yet: read now, for Add to collection…)
          const shc = $('#shcopy'); if (shc) shc.onclick = async () => { try { const d = await api('POST', `/shared/${a.user}/collections/${a.id}/duplicate`); clearPlPf(); keepMade(d && d.summary); if (!state.playlists.length || state.playlistsFailed) readPlaylists(true); toast(`Duplicated “${(d && d.summary && d.summary.name) || 'collection'}” to your collections`); const v = state.viewArg || {}; if (d && d.summary && d.summary.id && state.view === 'shared' && v.user === a.user && v.id === a.id) setView('playlist', d.summary.id); else if (state.view === 'playlists') render(); } catch (e) { toast(e.message, 'error'); } };
          const shl = $('#shlink', main); if (shl) shl.onclick = () => copyWithToast(sp.summary.link);
          const drawFollowSlot = (bm) => {
            if (!live()) return;
            const cur = $('#shfollow', main);
            if (!cur) return;
            if (!bm || bm._err) {
              if (bm && bm._err) {
                cur.outerHTML = '<span class="muted small" id="shfollow">Follow unavailable <button type="button" class="btn sm again" id="shfollowRetry">Try again</button></span>';
                const rt = $('#shfollowRetry', main);
                if (rt) rt.onclick = () => {
                  const had = document.activeElement === rt;
                  const act = watchAct(had, rt);
                  return api('GET', '/bookmarks').catch((er) => ({ _err: er })).then((res) => {
                    drawFollowSlot(res);
                    if (had && !act.acted() && live() && lostFocus()) {
                      const to = $('#shfollowRetry', main) || $('#shfollow', main) || $('[data-back]', main);
                      if (to) to.focus({ preventScroll: true });
                    }
                  }).finally(() => act.stop());
                };
              } else {
                cur.remove();
              }
              return;
            }
            let isFollowed = !!(sp.summary.link && (bm.posts || []).includes(sp.summary.link));
            // Play is the hero's one primary action; Follow stays secondary beside it.
            cur.outerHTML = `<button class="btn" id="shfollow" aria-pressed="${isFollowed}">${isFollowed ? `${icon('check')} Following` : `${icon('plus')} Follow`}</button>`;
            const shf = $('#shfollow', main);
            if (shf) shf.onclick = async () => {
              if (!sp.summary.link) return;
              try {
                const next = !isFollowed;
                if (next) await api('PUT', '/bookmarks', { uri: sp.summary.link });
                else await api('DELETE', `/bookmarks?uri=${encodeURIComponent(sp.summary.link)}`);
                isFollowed = next;
                state.followedGen = (state.followedGen || 0) + 1;
                state.followedReq = null;
                state.followedCache = null;
                homeCache.clear();
                if (live()) {
                  shf.setAttribute('aria-pressed', String(isFollowed));
                  shf.innerHTML = isFollowed ? `${icon('check')} Following` : `${icon('plus')} Follow`;
                } else if (state.view === 'playlists') {
                  render();
                }
                toast(isFollowed ? `Following “${sp.summary.name}”` : `Unfollowed “${sp.summary.name}”`);
              } catch (er) { toast(er.message, 'error'); }
            };
          };
          bmP.then(drawFollowSlot);
          let shTags = [];
          let shPub = { state: 'none', tags: [], faces: {} };
          let shTagsSeq = 0;
          let shUnread = false;
          const refreshSh = async (seq = ++shTagsSeq, { fromDialog = false } = {}) => {
            let unread = false;
            const [res, disc] = await Promise.all([
              canTag() && sp.summary.link ? api('GET', `/tags?uri=${encodeURIComponent(sp.summary.link)}`).catch(() => { unread = true; return null; }) : Promise.resolve(null),
              (offers('home') || offers('discover')) && sp.summary.link ? api('GET', `/discover/uri?uri=${encodeURIComponent(sp.summary.link)}`).catch(() => null) : Promise.resolve(null),
            ]);
            if (!live() || seq !== shTagsSeq) return { ok: false, hadBtn: false };
            const box = $('#shtags', main);
            const hadBtn = !!(box && document.activeElement === $('#shtag', box));
            if (res) { shTags = res.tags || []; shUnread = false; }
            else if (unread && !fromDialog) { shTags = []; shUnread = true; }
            if (disc) shPub = { state: 'ok', tags: disc.tags || [], faces: disc.faces || {} };
            if (res || disc || !fromDialog) drawShTags();
            return { ok: true, hadBtn };
          };
          const drawShTags = (wantFocusLabel = null, keepAddFocus = false) => {
            const box = $('#shtags', main);
            if (!box || !live()) return;
            const list = mergeCollectionTags(shTags, shPub.tags);
            const edit = !!(canTag() && sp.summary.link && !shUnread);
            const hadFocus = box.contains(document.activeElement);
            box.innerHTML = `${list.map((t) => tagChip(t.label, {
              count: t.count, own: !!t.own,
              ariaLabel: tagCountAria(t.label, { count: t.count, kind: 'collection', own: !!t.own }),
              attrs: `data-shtag-open="${esc(t.key)}"${edit ? ` aria-pressed="${!!t.own}"` : ''}`,
              title: t.own ? 'Your tag · tap to remove' : `${t.count} ${t.count === 1 ? 'person' : 'people'}`,
            })).join('')}${shUnread ? '<span class="muted small">Your tags didn’t load.</span>' : ''}${edit ? `<button type="button" class="ptag ptag-add" id="shtag" aria-label="Add a tag" title="Add a tag: public on your homeserver">${icon('plus')}</button>` : ''}`;
            const openShSheet = (lbl = null, anchor = null) => openTagSheet({
              title: sp.summary.name,
              kind: 'collection',
              groups: [{ scope: 'song', name: 'On this collection', ref: sp.summary.link ? { uri: sp.summary.link } : null, own: canTag() ? shTags : null, unread: shUnread, pub: shPub }],
              canEdit: edit,
              focusLabel: lbl,
              returnFocus: anchor,
              isLive: () => live() && !!$('#shtags', main),
              fallbackFocus: (unLbl = null) => {
                const cur = $('#shtags', main);
                if (!cur) return null;
                const key = lbl || unLbl;
                return (key && firstShown(`[data-shtag-open="${CSS.escape(key)}"]`, cur)) || firstShown('[data-shtag-open], #shtag', cur);
              },
              onMutate: () => refreshSh(),
            });
            bindTagLongPress(box, openShSheet);
            $$('[data-shtag-open]', box).forEach((b) => b.onclick = async (e) => {
              const lbl = b.dataset.shtagOpen;
              const entry = list.find((t) => t.key === lbl);
              const delLbl = (entry && entry.own && entry.own.label) || lbl;
              if (!canTag() || !sp.summary.link) { setView('tag', lbl); return; }
              if (shUnread) { toast('Your tags didn’t load yet', 'error'); return; }
              const hasOwn = !!(entry && entry.own);
              const had = document.activeElement === b;
              await busy(b, async () => {
                if (hasOwn) await api('DELETE', `/tags?uri=${encodeURIComponent(sp.summary.link)}&label=${encodeURIComponent(delLbl)}`);
                else { await api('PUT', '/tags', { uri: sp.summary.link, label: lbl }); markTagNoticeSeen(); }
                const seq = ++shTagsSeq;
                shTags = hasOwn ? shTags.filter((t) => cleanTag(t.label) !== lbl) : [...shTags, { label: lbl, synced: true }];
                invalidateTagCaches();
                toast(hasOwn ? `Removed #${lbl}` : `Tagged #${lbl}`, '', {
                  label: 'Undo',
                  run: async (had) => {
                    if (hasOwn) await api('PUT', '/tags', { uri: sp.summary.link, label: lbl });
                    else await api('DELETE', `/tags?uri=${encodeURIComponent(sp.summary.link)}&label=${encodeURIComponent(lbl)}`);
                    const uSeq = ++shTagsSeq;
                    invalidateTagCaches();
                    await refreshSh(uSeq);
                    if (had && live() && lostFocus() && !document.querySelector('dialog[open]')) {
                      const cur = $('#shtags', main);
                      const nt = cur && (firstShown(`[data-shtag-open="${CSS.escape(lbl)}"]`, cur) || firstShown('[data-shtag-open], #shtag', cur));
                      if (nt) nt.focus({ preventScroll: true });
                    }
                  },
                });
                await refreshSh(seq);
                if (had && lostFocus()) {
                  const cur = $('#shtags', main);
                  const nt = cur && ($(`[data-shtag-open="${CSS.escape(lbl)}"]`, cur) || $('[data-shtag-open], #shtag', cur));
                  if (nt) nt.focus({ preventScroll: true });
                }
              }, e).catch(() => {});
            });
            const tb = $('#shtag', box);
            if (tb) tb.onclick = () => {
              const was = document.activeElement === tb;
              const act = watchAct(was, 'dialog');
              let active = true;
              let doneWait = null;
              const waitDone = async () => {
                for (let p; (p = doneWait);) {
                  await Promise.resolve(p);
                  if (p === doneWait) break;
                }
              };
              const restoreFocus = (hadBtn = false) => {
                if (!live()) return;
                if ((hadBtn || (was && active && !act.acted())) && lostFocus()) {
                  const nt = $('#shtag', $('#shtags', main) || box);
                  if (nt) nt.focus({ preventScroll: true });
                }
              };
              return openTagDialog({ uri: sp.summary.link }, sp.summary.name, {
                onDone: (ch) => {
                  if (!ch || !live()) return;
                  const readSeq = ++shTagsSeq;
                  doneWait = refreshSh(readSeq, { fromDialog: true }).then(({ ok, hadBtn }) => {
                    if (live() && ok && readSeq === shTagsSeq) restoreFocus(hadBtn);
                  }).catch(() => { restoreFocus(); });
                },
              }).finally(() => waitDone().finally(() => {
                if (!doneWait) restoreFocus();
                active = false;
                act.stop();
              }));
            };
            if ((wantFocusLabel || (keepAddFocus && hadFocus)) && lostFocus()) {
              const to = (wantFocusLabel && $(`[data-shtag-open="${CSS.escape(wantFocusLabel)}"]`, box)) || (keepAddFocus && tb) || $('[data-shtag-open], #shtag', box);
              if (to) to.focus({ preventScroll: true });
            }
          };
          const initTagsSeq = shTagsSeq;
          shTagsP.then((res) => { if (!live() || shTagsSeq !== initTagsSeq) return; shTags = (res && res.tags) || []; shUnread = canTag() && !res; drawShTags(); });
          if (sp.summary.link && (offers('home') || offers('discover'))) {
            api('GET', `/discover/uri?uri=${encodeURIComponent(sp.summary.link)}`).then((disc) => {
              if (!live() || !disc || shTagsSeq !== initTagsSeq) return;
              shPub = { state: 'ok', tags: disc.tags || [], faces: disc.faces || {} };
              drawShTags();
            }).catch(() => {});
          }
          const sha = $('#shauthor'); if (sha) { sha.onclick = inAppClick(() => setView('person', a.user)); fillAuthorNames(sha); }
          break;
        }
        case 'playlist': {
          loadSvcRank(); // for the "Play this song from" menu's order
          // (drawn again where it stands, its sources found, a pin or a move: no skeleton, the
          // scroll and the focus kept, keepPlace)
          if (state.plSyncTimer) { clearTimeout(state.plSyncTimer); state.plSyncTimer = null; }
          if (state.plPfPollTimer) { clearTimeout(state.plPfPollTimer); state.plPfPollTimer = null; }
          const again = redrawing('playlist'); if (!again) loading();
          const plRead = ++plDraws; // (plWrite: a change's hold ends with a draw that read after it)
          const plId = state.viewArg;
          if (state.plPfPoll && (state.plPfPoll.id !== plId || state.plPfPoll.gen !== navGen)) state.plPfPoll = null;
          if (state.plPfRetry && (state.plPfRetry.id !== plId || state.plPfRetry.gen !== navGen)) { state.plPfRetry.ctl.abort(); state.plPfRetry = null; }
          const plChipOf = () => { const c = state.plFilterFocus; return c && c.id === plId && c.gen === navGen ? c : null; };
          if (state.plFilterFocus && !plChipOf()) { state.plFilterFocus.act.stop(); state.plFilterFocus = null; }
          const plMine = ++plGen; drawStale = () => plMine !== plGen || state.view !== 'playlist' || state.viewArg !== plId;
          // (under a hold: a read that doesn't answer ends in Try again after 15 s, plHolds; the
          // Pubky user's question gives up after 15 s of its own and the read goes on without it,
          // pubkyUser, so whichever 15 s end first decides. Drawn again (another device changed the
          // list), it doesn't wait for a user not known yet: it draws without it, and again once
          // the node answers, however late, pubkyKnown; Share asks for itself. A first draw whose
          // question gave up after its 15 s draws again on the late answer the same way)
          const plCut = plHolds.has(plId) ? new AbortController() : null; let plCutAt = null;
          if (plCut) { plCut.signal.why = new Error(`Couldn’t load this collection: ${phoneMode() ? 'this phone' : 'the node'} didn’t answer in time.`); plCutAt = setTimeout(() => plCut.abort(plCut.signal.why), PL_READ_MS); }
          // (the 15 s timer ends with the read, whichever way it ends)
          const plCutDone = () => clearTimeout(plCutAt);
          const drawOnPubky = () => { const stale = drawStale; pubkyKnown(stale).then(() => { if (!stale()) render(); }); };
          if (again && state.pubkyUser === undefined) drawOnPubky();
          else {
            try { await (plCut ? Promise.race([pubkyUser(), new Promise((_, no) => plCut.signal.addEventListener('abort', () => no(plCut.signal.why), { once: true }))]) : pubkyUser()); } catch (e) { plCutDone(); throw e; }
            if (state.pubkyUser === undefined && !isListener()) drawOnPubky();
          }
          // Where songs play from can take a while the first time (each service asked by ISRC):
          // the songs show at once, the chips follow.
          // (lastPf: the latest answer whatever its age, for the names of songs moved meanwhile; the chips
          // reuse it only under 30 s, cachedPf)
          const lastPf = state.plPf && state.plPf.id === plId ? state.plPf.data : null;
          const cachedPf = lastPf && Date.now() - state.plPf.at < 30000 ? lastPf : null;
          const pfFailed = !cachedPf && state.plPf && state.plPf.id === plId && state.plPf.failed && Date.now() - state.plPf.at < 30000;
          // A listener's collection plays what the library has: no play-from orders or pins (those are the owner's)
          const mine = isListener();
          // (prev: the answer before, for a song the next one leaves out)
          const prevPf = () => (state.plPf && state.plPf.id === plId ? state.plPf.data || state.plPf.prev : null);
          const pageSig = navCtl.signal;
          const askPf = () => {
            const seq = state.plPfSeq = (state.plPfSeq || 0) + 1;
            const staleAns = () => seq <= (state.plPfAns || 0);
            const req = api('GET', `/playlists/${encodeURIComponent(plId)}/play-from`, undefined, { signal: null });
            let timer = null;
            const bounded = (req.catch(() => {}), Promise.race([req, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), PL_READ_MS); })]));
            return bounded
              .then((x) => { if (!staleAns()) { state.plPfAns = seq; state.plPf = { id: plId, at: Date.now(), data: x, prev: prevPf() }; } return x; })
              .catch(() => { if (seq === state.plPfSeq && !staleAns() && !drawStale()) { state.plPfAns = seq; state.plPf = { id: plId, at: Date.now(), data: null, failed: true, prev: prevPf() }; } return null; })
              .finally(() => clearTimeout(timer));
          };
          const readPlInfo = () => {
            const seq = state.plInfoSeq = (state.plInfoSeq || 0) + 1;
            return api('GET', '/info').then((inf) => (inf && seq > (state.plInfoAns || 0) ? { seq, inf } : null)).catch(() => null);
          };
          const applyPlInfo = (got) => {
            if (!got || got.seq <= (state.plInfoAns || 0)) return false;
            state.plInfoAns = got.seq;
            state.info = got.inf;
            return true;
          };
          let pfP = mine ? Promise.resolve(null) : cachedPf ? Promise.resolve(cachedPf) : pfFailed ? Promise.resolve(null) : askPf();
          const dLibGen = state.libGen || 0;
          let d;
          try { d = await api('GET', `/playlists/${encodeURIComponent(plId)}`, undefined, plCut ? { signal: plCut.signal } : {}).finally(plCutDone); } catch (e) {
            if (drawStale()) throw e;
            const pfRetry = state.plPfRetry && state.plPfRetry.id === plId && state.plPfRetry.gen === navGen ? state.plPfRetry : null;
            const chipWas = plChipOf(); if (chipWas) { state.plFilterFocus = null; chipWas.act.stop(); }
            // A collection the node doesn't have (deleted here or on another device, an old link or
            // bookmark) says so in words, not "no playlist 7", with Back to Collections and no Try
            // again: asking again can't bring it back. Any other failure keeps its Try again. (Drawn
            // again in place, the focus on one of its controls goes to Back, not to the page's end;
            // so does the focus a change's hold took from its list, which ends here, plHolds)
            if (!(e && e.status === 404)) throw e;
            const retry = !!pfRetry && !pfRetry.acted;
            if (pfRetry) { pfRetry.ctl.abort(); state.plPfRetry = null; }
            const held = plHolds.get(plId); clearPlHold(plId);
            const at = document.activeElement; const onPage = main.contains(at) && at !== main;
            const heldOk = !!held && !!held.focus && (!held.focus.tf || (held.focus.tf.stop(), held.focus.tf.ok()));
            const had = onPage || ((retry || heldOk || (!!chipWas && !chipWas.act.acted())) && (!at || at === document.body || at === main));
            state.drawnPage = null; if (state.placeHold) state.placeHold();
            main.innerHTML = backBtn('playlists', 'Collections') + '<div class="notice" role="status" data-gone>This collection isn’t here any more.</div>';
            if (had) $('[data-back]', main).focus({ preventScroll: true });
            break;
          }
          // The answer kept from before goes by place too: if the list changed meanwhile (another
          // device moved or removed a song), a row would show one song and remove another, so it is
          // asked for again. A list whose order differs from the rows on screen (plShown) is drawn
          // at once with its chips still coming, whatever the age of the answer and whether one came
          // yet (the old rows would stay up to 1.2 s, each Remove going by place). Not under a hold:
          // its list takes no presses till the draw (plWrite)
          const fitsList = (x) => !!x && x.items.length === d.playlist.items.length && x.items.every((r, k) => r.uri === d.playlist.items[k].uri);
          const pfFits = fitsList(cachedPf);
          const shown = again && plShown && plShown.id === plId ? plShown.uris : null;
          const pfMoved = !mine && !pfFits && !pfFailed && !plHolds.has(plId) && !!shown && (shown.length !== d.playlist.items.length || shown.some((u, k) => u !== d.playlist.items[k].uri));
          // (reread: the list was already read again after this answer, which still doesn't fit; it
          // is used as it is, by song, and not asked for again: a node naming songs otherwise than
          // the list can't keep the draw asking. Only while the list is the one the answer was
          // checked against: a read that also brings another device's change asks again, so a song
          // added in it gets its name and where it plays. A page opened afresh asks again)
          const listIs = (uris) => !!uris && uris.length === d.playlist.items.length && uris.every((u, k) => u === d.playlist.items[k].uri);
          const pfReread = again && !!cachedPf && !pfFits && !mine && listIs(state.plPf && state.plPf.reread);
          const pfAfterRead = !!cachedPf && !pfFits && !mine && !pfReread;
          if (pfAfterRead) pfP = askPf();
          let pf = (pfFits && cachedPf) || (pfMoved ? undefined : await Promise.race([pfP, new Promise((r) => setTimeout(() => r(undefined), 1200))]));
          if (drawStale()) return;
          // (its library songs are known now: Play, Shuffle and Add ask for none of them again, playSongs)
          rememberTracks(d.tracks, dLibGen); rememberTracks(d.local_tracks, dLibGen);
          // (an answer asked before the list was read may be for the old places, another device having
          // changed it meanwhile: the rows wait for one that fits. One asked after the read that
          // doesn't fit says the list moved past this read: each row takes its own song's answer, by
          // uri and copy (never another song's by place), and the list is read once more, as for a
          // list moved under the rows on screen, so Remove and Move go by the places the node has)
          if (pf && !fitsList(pf) && !pfAfterRead && !pfReread) pf = undefined;
          // (every answer asked after the read that doesn't fit holds, whatever its names: the node
          // answers each song by the list's own uri (play_from.rs), so one that doesn't fit is a list
          // changed under the read, a song moved or put in by another device)
          const pfReadAgain = !!pf && pfAfterRead && !fitsList(pf);
          const pfPending = pf === undefined;
          const pfSeq = state.plPfSeq;
          // (the mark holds for the one read after it: an answer drawn otherwise loses it, so a list
          // moved again later asks for where its songs play again)
          // (reread: the list this answer was checked against, its songs' uris)
          const readUris = d.playlist.items.map((it) => it.uri);
          if (!pfPending && state.plPf && state.plPf.id === plId) state.plPf.reread = pfReadAgain && state.plPf.data === pf ? readUris : null;
          // (and the rows of this read go by places the node no longer has: until the read after
          // it has drawn them they take no presses, × / Move / a pin / the bar's Remove, as under a
          // change's hold, plWrite; that read ends the hold, or its 15 s end in Try again)
          // (the focus in the rows on screen, before this draw replaces them: the read that ends the hold gives it back)
          const holdForReread = (focus) => { if (!plHolds.has(plId)) { plHolds.set(plId, { id: plId, after: plDraws + 1, focus }); plHoldShow(); } };
          const focusWas = pfReadAgain ? plFocusOf(document.activeElement) : null;
          if (pfReadAgain) { const stale = drawStale; setTimeout(() => { if (!stale()) render(); }, 0); }
          // (a slow answer asked after the read that doesn't fit marks the next draw's read the same way.
          // One asked before the read that doesn't fit, dropped above, holds the rows too: the list
          // changed between the two, and which came first isn't known, so the rows on screen may go by
          // places the node no longer has. The read it asks for ends the hold, plWrite. All this also when a
          // newer draw came meanwhile, but only with the rows on screen: where that draw ended in Try again,
          // or in a collection that is gone, that stays)
          if (pfPending) { pf = null; let pfDone = false; pfP.then((x) => { pfDone = true; const here = state.view === 'playlist' && state.viewArg === plId; const rows = here && !!$('#plsongs', main); if (!here && state.plPfRetry && state.plPfRetry.id === plId) { state.plPfRetry.ctl.abort(); state.plPfRetry = null; } if (!pfReread && x && !fitsList(x) && state.plPf && state.plPf.id === plId && state.plPf.data === x) { if (pfAfterRead) state.plPf.reread = readUris; if (rows && plShown && plShown.id === plId && plShown.uris.join('\n') === readUris.join('\n')) holdForReread(plFocusOf(document.activeElement)); } if (rows && (x || pfSeq === state.plPfSeq)) render(); }); setTimeout(() => { const ps = $('#plsongs'); if (ps && state.view === 'playlist' && state.viewArg === plId) stillLoading(ps, 'Still finding where these songs play… services answer slowly the first time.', () => !pfDone); }, 0); }
          if (pf && pf.identity_pending && !mine) {
            const curPoll = state.plPfPoll && state.plPfPoll.id === plId && state.plPfPoll.gen === navGen
              ? state.plPfPoll
              : { id: plId, gen: navGen, attempt: 0 };
            if (curPoll.attempt < 4) {
              const delayMs = [1500, 3000, 5000, 8000][curPoll.attempt] || 8000;
              const stale = drawStale;
              const sig = navCtl && navCtl.signal;
              const plBusy = () => plHolds.has(plId) || selOn();
              const tmr = setTimeout(async () => {
                if (state.plPfPollTimer === tmr) state.plPfPollTimer = null;
                await waitPollFree(() => !stale(), plBusy, sig);
                if (stale()) return;
                const fresh = await askPf();
                if (!fresh || stale()) return;
                await waitPollFree(() => !stale(), plBusy, sig);
                if (stale()) return;
                state.plPfPoll = { id: plId, gen: navGen, attempt: curPoll.attempt + 1 };
                render();
              }, delayMs);
              state.plPfPollTimer = tmr;
              if (sig) sig.addEventListener('abort', () => { clearTimeout(tmr); if (state.plPfPollTimer === tmr) state.plPfPollTimer = null; }, { once: true });
            }
          }
          state.itemTitle = d.summary.name;
          // Each song as it plays here: the library file, a service, or unavailable (play_from.rs).
          // (a song listed twice: its k-th copy takes the earlier answer's k-th copy, each place its own pin)
          const lastByUri = new Map(); if (pfPending && lastPf) lastPf.items.forEach((x) => { if (!lastByUri.has(x.uri)) lastByUri.set(x.uri, []); lastByUri.get(x.uri).push(x); });
          const copyNo = []; const copiesSeen = new Map(); d.playlist.items.forEach((it, k) => { const n = copiesSeen.get(it.uri) || 0; copyNo[k] = n; copiesSeen.set(it.uri, n + 1); });
          // (an answer that doesn't fit the list, asked after the read: the list changed again
          // meanwhile, or the node names a song otherwise. Each row takes its own song's answer, by
          // uri and copy as lastByUri, never the one at its place; a song it leaves out keeps the
          // earlier answer's, as a pending draw does)
          const songsOf = (pfVal, pendingVal) => {
            const byUriOf = (x) => { const m = new Map(); (x ? x.items : []).forEach((r) => { if (!m.has(r.uri)) m.set(r.uri, []); m.get(r.uri).push(r); }); return m; };
            const pfOk = !!pfVal && fitsList(pfVal);
            const earlier = pfVal && !pfOk
              ? (state.plPf && state.plPf.id === plId && state.plPf.data === pfVal ? state.plPf.prev : lastPf !== pfVal ? lastPf : null)
              : null;
            const byUri = pfVal && !pfOk ? byUriOf(pfVal) : null;
            const byUriWas = pfVal && !pfOk ? byUriOf(earlier) : null;
            const pfAt = (k) => {
              if (!pfVal) return undefined;
              if (pfOk) return pfVal.items[k];
              const u = d.playlist.items[k].uri;
              return (byUri.get(u) || [])[copyNo[k]] || (byUriWas.get(u) || [])[copyNo[k]];
            };
            return d.playlist.items.map((it, k) => {
              const kind = d.entries && d.entries[k] && d.entries[k].kind;
              if (kind === 'link' || kind === 'post') return linkCardRow(k + 1, it.uri, kind);
              const ea = kind === 'album' && d.entries[k].album;
              if (ea) return { no: k + 1, card: true, canTag: true, kind: 'album', albumId: ea.id, title: ea.title, artist: ea.album_artist || '', sub: ea.tracks ? countOf(ea.tracks, 'songs') : '', page: it.uri };
              const t = d.tracks[k]; const r = pfAt(k);
              const base = r ? { plays: r.plays_from, pinned: !!(r.pin && !r.pin_unavailable), pinLost: !!r.pin_unavailable, unavailable: r.plays_from ? null : (r.reason || 'Not on your connected services'), sources: r.sources, connect: r.connect } : {};
              const lib = r && r.plays_from && r.plays_from.service === 'library';
              const rowId = (tr, uri) => (tr.id != null || canonicalUrl(Array.isArray(tr.canonical) ? tr.canonical[0] : tr.canonical) ? trackPageId(tr) : idOf(uri));
              const albOf = (x) => (x && typeof x.album === 'string' ? x.album : x && x.album && x.album.title) || '';
              const albIdOf = (x) => (x && x.album_id) || (x && x.album && x.album.id != null ? 'lib-' + x.album.id : null);
              if (t && pendingVal) return { pending: true, no: k + 1, title: t.title, artist: artists(t) || t.artist || '', artists: t.artists, ...(t.image ? { image: t.image } : {}), album: albOf(t), album_id: albIdOf(t), duration_ms: t.duration_ms, track_id: t.id ?? null, id: rowId(t, it.uri), ...(t.id == null ? { page: it.uri } : {}) };
              if (t && (!r || lib)) return { ...base, no: k + 1, title: t.title, artist: artists(t) || t.artist || '', artists: t.artists, ...(t.image ? { image: t.image } : {}), artist_id: t.artists && t.artists[0] && t.artists[0].id != null ? 'lib-' + t.artists[0].id : null, album: albOf(t), album_id: albIdOf(t), duration_ms: t.duration_ms, track_id: t.id ?? null, id: rowId(t, it.uri), ...(t.id == null ? { page: it.uri } : {}) };
              if (r) return { ...base, no: k + 1, title: itemName({ title: r.title || (t && t.title), site: r.site, uri: r.uri || it.uri, plays: r.plays_from }), artist: r.artist || (t && (artists(t) || t.artist)) || '', album: r.album || albOf(t), album_id: r.album_id || albIdOf(t), image: r.image || (t && t.image) || null, duration_ms: r.duration_ms ?? (t && t.duration_ms), track_id: lib ? r.track_id : null, uri: r.stream_uri || null, page: r.page || it.uri, id: idOf(it.uri) };
              const was = pendingVal && lastPf && (lastByUri.get(it.uri) || [])[copyNo[k]];
              if (was) return { no: k + 1, title: itemName({ title: was.title, site: was.site, uri: was.uri || it.uri, plays: was.plays_from }), artist: was.artist, album: was.album || '', album_id: was.album_id || null, image: was.image, duration_ms: was.duration_ms, uri: was.stream_uri || null, pending: true, page: was.page || it.uri, id: idOf(it.uri) };
              return { no: k + 1, title: pendingVal ? 'Loading…' : itemName({ title: null, site: null, uri: it.uri }), pending: pendingVal, page: it.uri, id: idOf(it.uri) };
            });
          };
          const songs = songsOf(pf, pfPending);
          const localKeys = (d.local_tracks || []).map((t) => String(t.id)); // (each local song's own id, plFocusOf)
          const localSongs = (d.local_tracks || []).map((t, k) => ({ no: k + 1, title: t.title, artist: artists(t), artists: t.artists, artist_id: t.artists && t.artists[0] && t.artists[0].id != null ? 'lib-' + t.artists[0].id : null, album: t.album && t.album.title, album_id: t.album && t.album.id != null ? 'lib-' + t.album.id : null, duration_ms: t.duration_ms, track_id: t.id, id: trackPageId(t) }));
          const total = [...songs, ...localSongs].reduce((a, t) => a + (t.duration_ms || 0), 0);
          const songCount = songs.filter((t) => !t.card).length;
          const albumCount = songs.filter((t) => t.kind === 'album' && t.albumId != null).length;
          const linkCount = songs.length - songCount - albumCount;
          // (Shuffle from two songs, as Bookmarks and a genre have it: one would play the same as Play. An
          // album entry plays as its songs (a listener's card, the owner's whole album), so it counts as two.
          // Once drawn, it stays while a song is left: one taken away with × or by another device doesn't
          // move Play on and ⋯ under a finger, nor drop a focus on Shuffle, as on an album page)
          const songsHere = songCount + localSongs.length + 2 * (d.entries || []).filter((e) => e && e.kind === 'album').length;
          const oneSong = songsHere <= 1 && !(again && songsHere === 1 && $('#plshuffle', main));
          // How many are in this library: the source chips above the songs say it when they show; a listener (no chips)
          // or a failed source lookup gets it on the top line, as a shared playlist's "N play here"
          const libNote = songCount + localSongs.length && (mine || (!pf && !pfPending)) ? ` · ${d.tracks.filter((t, k) => t && !(songs[k] && songs[k].card)).length + localSongs.length} in this library` : '';
          const empty = (t) => `<p class="muted small">${t}</p>`;
          // Summary bar: "12 songs · 8 Library · 3 TIDAL · 1 unavailable", each part a filter.
          const rowSrcKey = (t) => (t.kind === 'album' && t.albumId != null ? 'library' : t.unavailable ? 'none' : t.plays ? t.plays.service : null);
          const counts = new Map(); songs.forEach((t) => { const key = rowSrcKey(t); if (key) counts.set(key, (counts.get(key) || 0) + 1); });
          // (a chip whose songs are all gone, removed or now playing from elsewhere, goes off: the
          // whole playlist shows again with "N songs" on, never an empty list with no chip on. Only an
          // answer that came says so: a failed one keeps the chip chosen, the rows showing unfiltered
          // with "Try again" until an answer comes, and the chip is on again then)
          if (state.plFilter && state.plFilter.id === plId && pf && !counts.has(state.plFilter.key)) state.plFilter = null;
          const filt = (pf || pfPending) && state.plFilter && state.plFilter.id === plId ? state.plFilter.key : null;
          // While the play-from answer is on its way, its chip row keeps its place, so the songs don't jump (second review #20)
          const summaryBar = pfPending && songs.length ? '<div class="chips plsummary" aria-hidden="true"><span class="chip skeleton chip-sk"></span><span class="chip skeleton chip-sk"></span></div>' : pf && songs.length ? `<div class="chips plsummary" role="group" aria-label="Filter by source"><button class="chip ${filt ? '' : 'on'}" data-pfilter="" aria-pressed="${!filt}">${countOf(songCount + albumCount, albumCount ? 'items' : 'songs')}</button>${[...counts.entries()].sort((a, b) => (a[0] === 'none') - (b[0] === 'none') || b[1] - a[1]).map(([key, n]) => `<button class="chip ${filt === key ? 'on' : ''} ${key === 'none' ? 'warnchip' : ''}" data-pfilter="${esc(key)}" aria-pressed="${filt === key}">${key === 'none' ? '' : svcBadge(key)}${fmtCount(n)} ${key === 'none' ? 'unavailable' : esc(srcName(key))}</button>`).join('')}</div>` : '';
          const pfNote = !mine && !pf && !pfPending && songs.length ? '<p class="muted small pfnote" role="status">Couldn’t find where these songs play. <button class="link" id="pfretry">Try again</button></p>' : '';
          // Whose homeserver a shared copy is on: the owner's Pubky identity, or the listener's own
          const sharerRaw = mine ? state.me && state.me.key : state.pubkyUser;
          const sharer = typeof sharerRaw === 'string' ? sharerRaw : (sharerRaw && (sharerRaw.pubky || sharerRaw.key)) || '';
          const pub = d.summary.visibility === 'public';
          const postUri = sharer ? `pubky://${sharer.replace(/^pubky/, '')}/pub/social/v1/posts/${d.summary.id}` : null;
          const phoneSyncErr = phoneMode() && d.summary.synced === false && state.info && state.info.sync_error ? state.info.sync_error : null;
          const shareLbl = phoneMode() && pub && d.summary.synced === false ? 'Sharing…' : (pub ? 'Public' : 'Share');
          const shareAria = shareLbl === 'Sharing…' ? 'Sharing on Pubky' : pub ? 'Public on Pubky' : 'Share on Pubky';
          const sharingActions = `<button class="btn ghost hero-zone plshare-btn" id="plshare" aria-pressed="${pub}" aria-haspopup="${pub ? 'menu' : 'dialog'}"${pub ? ' aria-expanded="false"' : ''} aria-label="${shareAria}" title="${shareAria}">${icon('upload')}<span class="lbl"> ${shareLbl}</span></button>`;
          const sharingNote = phoneMode()
            ? (phoneSyncErr
              ? `${d.summary.public_kept ? 'The public copy is still up. ' : ''}Sync paused: ${esc(phoneSyncErr)} <button type="button" class="link" id="plsyncretry">Try again</button>`
              : pub
                ? (d.summary.synced ? 'Public on Pubky. Anyone with the link can open it.' : 'Sharing… pushing public copy to your homeserver.')
                : (d.summary.synced ? 'Private on your homeserver.' : d.summary.public_kept ? 'Private on this phone; the public copy goes on the next sync.' : toHomeserver() ? 'Private on this phone; updating your homeserver…' : 'Private on this phone.'))
            : pub
              ? (d.summary.synced ? 'Public on Pubky. Anyone with the link can open it.' : mine ? 'Public copy pending: shared once your homeserver answers.' : 'Public copy pending: shared on the next sync with your homeserver.')
              : (d.summary.synced ? 'Private on your homeserver.' : d.summary.public_kept ? (mine ? 'Private on this node; the public copy goes once your homeserver answers.' : 'Private on this node; the public copy goes on the next sync.') : mine ? 'Private; it waits on this node until your homeserver answers.' : toHomeserver() ? 'Private on this node; saved to your homeserver on the next sync.' : 'Private on this node.');
          // (a song's control that had focus before this draw: put back on that same song wherever it
          // is now, or passed on, plFocusIn, never by its place in the list (keepPlace's way): another
          // device removing or moving a song above it would put it on another song's ×, Move or row)
          const rowWas = again ? plFocusOf(document.activeElement) : null;
          const seenWas = (f) => { if (!f || f.song == null) return false; const j = plPlaceOf(plKeysOf(f.box), f.song, f.copy); const row = j < 0 ? null : $(`#${f.box} [data-srow="${j}"]`, main); return !!row && row.getClientRects().length > 0 && inSight(row); };
          const rowSeen = seenWas(rowWas); const heldWas = plHolds.get(plId); const heldSeen = !again || (!!heldWas && seenWas(heldWas.from || heldWas.focus));
          // (a source chip with the focus, the chips being read again: it is kept for the draw that has them)
          const isChip = (f) => !!f && f.song == null && /^button\[data-pfilter/.test(f.sel); const onChip = isChip(rowWas);
          const keepChip = (f) => { const c = plChipOf(); if (c) c.act.stop(); state.plFilterFocus = { id: plId, gen: navGen, f, act: watchAct() }; };
          if (pfPending && onChip) keepChip(rowWas);
          // (Play with the focus, the last song taken away: it can't be pressed now, on to ⋯)
          const onPlay = again && !songsHere && !!document.activeElement && document.activeElement.matches('#plplay, [data-sticky-play]');
          const plOwned = !!rowWas && (rowWas.song != null || (!pfPending && onChip));
          const place = again ? keepPlace(plOwned) : null;
          // (the eyebrow is the kind alone: who sees the playlist and where it is kept is the sharing
          // note's sentence under the buttons, said once, at every width)
          main.innerHTML = backBtn('playlists', 'Collections') + `<div class="hero">${mosaic(d.summary.covers, d.summary.name)}<div><div class="eyebrow">Collection</div><h1>${esc(d.summary.name)}</h1><p class="sub">${countOf(songCount + localSongs.length, 'songs')}${albumCount ? ` · ${countOf(albumCount, 'albums')}` : ''}${linkCount ? ` · ${countOf(linkCount, 'links')}` : ''}${total ? ' · ' + mins(total) : ''}${libNote}</p>
              <div class="actions" style="margin-top:12px"><button class="btn primary" id="plplay"${songsHere ? '' : ' disabled title="Nothing to play yet"'}>${icon('play')} Play</button>${oneSong ? '' : `<button class="btn" id="plshuffle">${icon('shuffle')} Shuffle</button>`}<button class="btn hero-zone" id="plzone" aria-label="Play on…" title="Play on…">${icon('zone')}<span class="lbl"> Play on…</span></button><button class="btn sm" id="pltagai" data-empty="${songsHere ? '0' : '1'}"${aiReady() && songsHere && canTag() ? '' : ' hidden'}>${icon('tag')} Tag these</button>${sharingActions}<button aria-haspopup="menu" aria-expanded="false" class="btn ghost" id="plmore" title="More">${icon('more')}</button></div><p class="muted small" id="plsyncnote" role="status">${sharingNote}</p><div class="pl-tags" id="pltags"><span class="pill ${pub ? 'ok' : ''}" id="plvis">${pub ? 'Public' : 'Private'}</span>${canTag() ? `<button type="button" class="ptag ptag-add" id="pltag" aria-label="Add a tag" title="Add a tag: public on your homeserver">${icon('plus')}</button>` : ''}</div></div></div>`
            // (a collection whose songs are all on this node only lists them below: no Songs card
            // saying "This collection is empty" over them; it stays in the page, hidden, for its bindings).
            // An empty one leads to the songs, as empty Bookmarks do (favWayOn: Open Songs, or Add music
            // while the library has none); no "import a file": an import always makes a new collection
            + `<section class="section" id="plsongs"${!songs.length && localSongs.length ? ' hidden' : ''}><div class="section-head"><h3>Songs</h3></div>${summaryBar}${pfNote}${songs.length ? songRows(songs, { numbers: 'index', rowClass: (t) => `${t.unavailable ? 'unavail' : ''}${filt && !t.pending && rowSrcKey(t) !== filt ? ' filtered' : ''}`, extra: (t, k) => `${sourceChip(t, k)}<span class="row-actions q-actions"><button class="icon-btn" data-pup="${k}" data-wd="up" title="Move up" aria-label="${esc(rowWords.up(t.title))}" ${k === 0 ? 'disabled' : ''}>${icon('chevron', 'ic up')}</button><button class="icon-btn" data-pdown="${k}" data-wd="down" title="Move down" aria-label="${esc(rowWords.down(t.title))}" ${k === songs.length - 1 ? 'disabled' : ''}>${icon('chevron')}</button><button class="icon-btn" data-rm="${k}" data-wd="unlist" title="Remove" aria-label="${esc(rowWords.unlist(t.title))}">${icon('close')}</button></span>` }) : emptyState('playlist', 'This collection is empty', 'Add songs from any ⋯\u00a0menu.', favWayOn(), true)}</section>`
            // Songs not identified yet stay here when the collection goes to a homeserver: their own section says
            // so. Without a homeserver nothing goes anywhere: no sync to explain, and alone they are the Songs.
            + (localSongs.length ? `<section class="section" id="pllocal"><div class="section-head"><h3>${!toHomeserver() ? (songs.length ? 'Not identified yet' : 'Songs') : phoneMode() ? 'On this phone only' : 'On this node only'}</h3>${!toHomeserver() && !songs.length ? '' : `<span class="muted small">${countOf(localSongs.length, 'songs')}</span>`}</div>${toHomeserver() ? `<p class="muted small">Not identified yet, so they stay on ${phoneMode() ? 'this phone' : 'this node'} and aren't synced. Pick which song each one is (⋯ › Which song is this?…) and it joins the collection on your homeserver.</p>` : ''}${songRows(localSongs, { numbers: 'index', extra: (t, k) => `<button class="icon-btn" data-lrm="${k}" title="Remove from this collection" aria-label="Remove ${esc(t.title)} from this collection">${icon('close')}</button>` })}</section>` : '')
            // (no description, no Description section: adding one is ⋯ › Add a description…)
            + (d.playlist.description ? `<section class="section" id="pldescsec"><div class="section-head"><h3>Description</h3><button class="link" id="pldesc" aria-label="Edit description">Edit</button></div><p>${esc(d.playlist.description)}</p></section>` : '')
            + '<section class="section" id="plsuggest"></section>';
          $$('[data-back]', main).forEach((el) => { el.onclick = () => goBack('playlists'); });
          renderSuggestedSongs({
            box: $('#plsuggest', main),
            kind: 'playlists',
            id: d.summary.id,
            again,
            isCurrent: () => !drawStale(),
            onAdded: () => { clearPlPf(); render(); },
          });
          // Phones hide a row's Move up / Move down / Remove buttons (no room next to the title):
          // the row's ⋯ menu offers them first (head), as a Queue row's ⋯ does, and presses the same buttons
          const rowActs = (k, row) => (row && $('.q-actions', row) && getComputedStyle($('.q-actions', row)).display === 'none' ? [['pup', 'Move up', 'upload'], ['pdown', 'Move down', 'download'], ['rm', 'Remove from collection', 'trash']].filter(([a]) => { const b = $(`[data-${a}]`, row); return b && !b.disabled; }).map(([a, label, ic]) => ({ label, icon: ic, head: true, run: () => $(`[data-${a}]`, row).click() })) : []);
          const holdPlaySpin = (el, fn) => {
            const row = el && el.closest ? el.closest('[data-srow]') : null;
            const sel = !el ? null
              : el.id ? `#${CSS.escape(el.id)}`
              : el.matches && el.matches('[data-sticky-play]') ? '[data-sticky-play]'
              : row ? (el.matches('[data-splay]') ? '[data-splay]' : el.matches('[data-smore]') ? '[data-smore]' : '')
              : null;
            // (a row by its song and which copy of it, plPlaceOf: one above it can go or move meanwhile)
            const keys = d.playlist.items.map((it) => it.uri); const song = row && sel != null && !el.id ? keys[Number(row.dataset.srow)] : null;
            const copy = song == null ? 0 : keys.slice(0, Number(row.dataset.srow)).filter((x) => x === song).length;
            const p = busy(el, fn);
            if (p && typeof p.then === 'function' && (sel || song != null)) {
              const wait = { id: plId, gen: navGen, sel, song, copy, p, at: Date.now() };
              state.plPlayWait = wait;
              const clear = () => { if (state.plPlayWait === wait) state.plPlayWait = null; };
              p.then(clear, clear);
            }
            return p;
          };
          const linkPageSignal = (sig, cancelOnLeave = true) => {
            if (!cancelOnLeave || !pageSig) return { signal: sig, stop: () => {} };
            const ac = new AbortController();
            const abortFrom = (why) => { if (!ac.signal.aborted) { ac.signal.why = why; ac.abort(why); } };
            const onTurn = () => abortFrom((sig && sig.why) || ac.signal.why);
            const onPage = () => abortFrom(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (sig) { if (sig.aborted) onTurn(); else sig.addEventListener('abort', onTurn, { once: true }); }
            if (pageSig.aborted) onPage(); else pageSig.addEventListener('abort', onPage, { once: true });
            return {
              signal: ac.signal,
              stop: () => {
                if (sig) sig.removeEventListener('abort', onTurn);
                pageSig.removeEventListener('abort', onPage);
              },
            };
          };
          const waitPf = (sig, cancelOnLeave = true) => {
            const racers = [pfP];
            for (const s of [sig, cancelOnLeave ? pageSig : null]) {
              if (!s) continue;
              racers.push(new Promise((_, rej) => {
                const abortErr = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
                const f = () => rej(s === sig && s.why ? s.why : abortErr());
                if (s.aborted) f(); else s.addEventListener('abort', f, { once: true });
              }));
            }
            return racers.length === 1 ? pfP : Promise.race(racers);
          };
          const playPlRow = (list, idx, how, pfArg, anchorEl, fallback, opts) => {
            const spinEl = anchorEl && anchorEl.matches && anchorEl.matches('[data-srow]') ? ($('[data-splay]', anchorEl) || anchorEl) : anchorEl;
            if (mine || !pfPending) return playSongs(opts && opts.one != null ? [list[idx]].filter(Boolean) : list, opts && opts.one != null ? 0 : idx, how, pfArg, anchorEl, fallback, opts);
            const add = how === 'next' || how === 'end';
            const gen = (opts && opts.gen) ?? navGen;
            return holdPlaySpin(spinEl, () => takeTurn({ ...(opts || {}), how, gen }, async (o) => {
              const cancelOnLeave = !onBrowser(o);
              let resolved;
              try { resolved = await waitPf(o.turn && o.turn.signal, cancelOnLeave); }
              catch (e) { if (e && e.name !== 'AbortError' && (add || !overtaken(o.ask))) toast(e.message, 'error'); return false; }
              if ((cancelOnLeave && o.gen !== navGen) || (!add && overtaken(o.ask))) return false;
              const usePf = resolved && (!resolved.items || fitsList(resolved) || pfAfterRead || pfReread) ? resolved : null;
              const nextSongs = songsOf(usePf, false).filter((t) => !t.card);
              const useList = opts && opts.one != null ? [nextSongs[opts.one]].filter(Boolean) : nextSongs;
              const useIdx = opts && opts.one != null ? 0 : idx;
              return playSongs(useList, useIdx, how, pfArg, anchorEl, fallback, o);
            }));
          };
          const plPlayableSongs = songs.filter((t) => !t.card);
          bindSongRows($('#plsongs'), songs, { rowExtra: rowActs, play: playPlRow, playOne: (idx, how, btn) => playPlRow(plPlayableSongs, idx, how, null, btn, undefined, { row: true, one: idx }) });
          const pfr = $('#pfretry');
          if (pfr) pfr.onclick = () => {
            const had = document.activeElement === pfr;
            if (state.plPfRetry) state.plPfRetry.ctl.abort();
            let r = null;
            if (had) {
              const ctl = new AbortController();
              r = { id: plId, gen: navGen, acted: false, ctl };
              const mark = (e) => { if (e.repeat) return; r.acted = true; ctl.abort(); }; // (the press still held is this one)
              for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, mark, { capture: true, passive: true, signal: ctl.signal });
              navCtl.signal.addEventListener('abort', () => { ctl.abort(); if (state.plPfRetry === r) state.plPfRetry = null; }, { once: true, signal: ctl.signal });
            }
            state.plPfRetry = r;
            clearPlPf();
            render();
          };
          // A change by place still waiting for a read made after it holds this list too (plWrite),
          // its bar too; the read after it ends the hold (before Select carries over, so its bar takes presses),
          // and the focus the hold took goes back to its place (heldFocus, below)
          let heldFocus = null;
          const plHoldNow = plHolds.get(plId);
          if (plHoldNow) {
            if (plRead < plHoldNow.after) plHoldShow();
            else { if (again || plHoldNow.retry === navGen) heldFocus = plHoldNow.retry != null ? plSettle(plHoldNow.focus) : plHoldNow.focus; clearPlHold(plId); } // (a fresh open keeps its own place; Try again, on this visit, is in place. A focus handed on by the press keeps its kind in the read that ends its hold, not after Try again, a second press: plSettle)
          }
          // (after a change's hold this read ended: the read again takes its focus on)
          if (pfReadAgain && !plHolds.has(plId)) { holdForReread(plSettle(heldFocus) || focusWas); heldFocus = null; }
          // Multi-select Play / Add to queue waits for play-from when still loading, and expands selected library album cards
          const playPlSelect = (pickedIdx, how, anchorEl, playOpts = {}) => {
            const gen = playOpts.gen ?? navGen;
            const add = how === 'next' || how === 'end';
            const wait = !mine && pfPending;
            const pickedEntries = pickedIdx.map((k) => d.entries && d.entries[k]).filter(Boolean);
            const needAlbums = pickedEntries.some((e) => e.kind === 'album' && e.album && e.album.id != null);
            const btnNow = () => (anchorEl && !anchorEl.isConnected && selBar && $(`[data-sel="${how === 'replace' ? 'play' : 'queue'}"]`, selBar)) || anchorEl;
            const finish = (useSongs, albums, o) => {
              let missingAlbums = 0;
              const expanded = pickedIdx.flatMap((k) => {
                const e = d.entries && d.entries[k];
                if (e && e.kind === 'album' && e.album && e.album.id != null) {
                  const ts = albums.get(e.album.id) || [];
                  if (!ts.length) missingAlbums += 1;
                  return ts.map(albumSongItem);
                }
                const t = useSongs[k];
                return t && !t.card ? [t] : [];
              });
              if (!expanded.length) {
                if (o.ref) o.ref.zoneRefused = true;
                toast(missingAlbums ? 'None of its songs is in this library' : 'Nothing to play: links and posts open, they don’t play', missingAlbums ? 'error' : '');
                return false;
              }
              const left = missingAlbums ? `${countOf(missingAlbums, 'albums')} not in this library` : '';
              const nextOpts = left ? { ...o, leftOut: o.leftOut ? `${left}, ${o.leftOut}` : left } : o;
              return playSongs(expanded, 0, how, null, btnNow(), undefined, nextOpts);
            };
            if (!wait && !needAlbums) return finish(songs, new Map(), playOpts);
            return busy(anchorEl, () => takeTurn({ ...playOpts, how, gen }, async (o) => {
              const cancelOnLeave = !onBrowser(o);
              let useSongs = songs;
              if (wait) {
                let resolved;
                try { resolved = await waitPf(o.turn && o.turn.signal, cancelOnLeave); }
                catch (e) { if (e && e.name !== 'AbortError' && (add || !overtaken(o.ask))) { if (o.ref) o.ref.zoneRefused = true; toast(e.message, 'error'); } return false; }
                if ((cancelOnLeave && o.gen !== navGen) || (!add && overtaken(o.ask))) return false;
                const usePf = resolved && (!resolved.items || fitsList(resolved) || pfAfterRead || pfReread) ? resolved : null;
                useSongs = songsOf(usePf, false);
              }
              let albums = new Map();
              if (needAlbums) {
                if (!onBrowser(o) && !needZone(zoneOf(o), { play: true, gen: o.gen, ref: o.ref })) return false;
                const ls = linkPageSignal(o.turn && o.turn.signal, cancelOnLeave);
                const firstTitle = pickedIdx.length === 1 ? ((useSongs[pickedIdx[0]] && useSongs[pickedIdx[0]].title) || '') : (d.summary.name || '');
                const rw = readWait(zoneOf(o), firstTitle, ls.signal, 20, add);
                try {
                  albums = await readCollectionAlbums(d, rw.signal, rw.read, dLibGen, pickedEntries);
                  if ((cancelOnLeave && o.gen !== navGen) || (!add && overtaken(o.ask))) return false;
                  rw.keep();
                  return await finish(useSongs, albums, o);
                } catch (e) {
                  if (e && e.name !== 'AbortError' && (add || !overtaken(o.ask))) { if (o.ref) o.ref.zoneRefused = true; toast(e.message, 'error'); }
                  return false;
                } finally { ls.stop(); rw.drop(); }
              }
              return finish(useSongs, albums, o);
            }), playOpts.ev);
          };
          const canUndoCollection = () => !!(state.info && (state.info.collection_undo || (Array.isArray(state.info.capabilities) && state.info.capabilities.includes('collection-undo'))));
          const canBatchRemoveLocal = () => !!(state.info && (state.info.local_batch_remove || (Array.isArray(state.info.capabilities) && state.info.capabilities.includes('local-batch-remove'))));
          const localListHash = (tracks) => {
            const s = (tracks || []).map((t) => t.id).join(',');
            let h = 0xcbf29ce484222325n;
            for (let i = 0; i < s.length; i++) {
              h ^= BigInt(s.charCodeAt(i));
              h = BigInt.asUintN(64, h * 0x100000001b3n);
            }
            return h.toString(16).padStart(16, '0');
          };
          const titleOfPlItem = (it, song) => {
            if (song && song.title && !song.pending && song.title !== 'Loading…') return song.title;
            return it ? itemName({ uri: it.uri }) : '';
          };
          const restoreCollectionItems = async (targetPlId, snap, opts = {}) => {
            const hadToastFocus = focusLeft();
            const act = watchAct(hadToastFocus, '#toast, dialog');
            const opId = opts.opId || `cr-${Date.now()}-${state.plRestoreSeq = (state.plRestoreSeq || 0) + 1}`;
            const noun = opts.noun || 'songs';
            const totalItems = (snap.items ? snap.items.length : 0) + (snap.local ? snap.local.length : 0);
            const singleTitle = totalItems === 1 ? ((snap.items && snap.items[0] && snap.items[0].title) || (snap.local && snap.local[0] && snap.local[0].title) || '') : '';
            const whatText = totalItems === 1 && singleTitle ? `“${singleTitle}”` : countOf(totalItems, noun);
            const onHere = () => state.view === 'playlist' && state.viewArg === targetPlId;
            const waitMsg = totalItems === 1 && singleTitle ? `Putting “${singleTitle}” back…` : `Putting ${countOf(totalItems, noun)} back…`;
            let waitTimer = setTimeout(() => { waitTimer = null; toast(waitMsg, 'wait'); }, 400);
            let heldHere = false;
            const releaseHoldUi = () => {
              $$('#plsongs, #pllocal').forEach((x) => { x.inert = false; });
              heldHere = false;
              if (!onHere() || plHeld(targetPlId)) return;
              const bar = $('.selbar');
              if (!bar) return;
              const sec = (selOn() && selOn().section && selOn().section.isConnected && main.contains(selOn().section)) ? selOn().section : $('#plsongs', main);
              const hasChecked = !!(sec && $('.selbox input:checked', sec));
              const hasVis = !!(sec && $('.srow[data-srow]:not(.filtered), .track[data-i]:not(.filtered)', sec));
              $$('button[data-sel]', bar).forEach((b) => {
                const k = b.dataset.sel;
                b.disabled = k === 'cancel' ? false : k === 'all' ? !hasVis : !hasChecked;
              });
            };
            try {
              const retryAt = opts.retryAt || 0;
              const waitMs = retryAt > Date.now() ? Math.min(60000, retryAt - Date.now()) : 0;
              if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
              if (onHere()) {
                await waitPlHold(targetPlId);
                if (plHeld(targetPlId)) clearPlHold(targetPlId);
                heldHere = true;
                plHoldShow();
              }
              const body = {
                op_id: opId,
                items: (snap.items || []).map((x) => ({
                  index: x.index,
                  uri: x.uri,
                  ...(x.added_at != null ? { added_at: x.added_at } : {}),
                  ...(x.source ? { source: x.source } : {}),
                  ...(x.after_copies != null ? { after_copies: x.after_copies } : {}),
                })),
                local: (snap.local || []).map((x) => ({
                  index: x.index,
                  track_id: x.track_id,
                  ...(x.after_copies != null ? { after_copies: x.after_copies } : {}),
                })),
              };
              const res = await api('POST', `/playlists/${encodeURIComponent(targetPlId)}/items/restore`, body);
              if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; } else toastDone(waitMsg);
              if (res && res.summary) {
                editPlaylists((l) => l.map((p) => (p.id === targetPlId ? { ...p, ...res.summary } : p)));
              }
              const restored = (res && res.restored) || 0;
              const already = (res && res.already_present) || 0;
              const failed = (res && Array.isArray(res.failed) ? res.failed : []);
              if (state.plPf && state.plPf.id === targetPlId) state.plPf = null;

              const titleForFailure = (f) => {
                if (f.kind === 'local' && f.track_id != null && snap.local) {
                  const m = snap.local.find((x) => x.track_id === f.track_id);
                  if (m && m.title) return m.title;
                }
                if (f.uri && snap.items) {
                  const m = snap.items.find((x) => x.uri === f.uri);
                  if (m && m.title) return m.title;
                }
                return '';
              };

              if (heldHere) {
                $$('#plsongs, #pllocal').forEach((x) => { x.inert = false; });
                heldHere = false;
              }
              if (onHere()) {
                let targetFocus = null;
                if (hadToastFocus && !act.acted()) {
                  if (snap.items && snap.items.length && res && res.playlist && Array.isArray(res.playlist.items)) {
                    const uris = res.playlist.items.map((it) => it.uri);
                    const first = [...snap.items].sort((a, b) => a.index - b.index)[0];
                    const idx = !first ? -1 : uris[first.index] === first.uri ? first.index : uris.indexOf(first.uri);
                    if (idx >= 0) targetFocus = plSongFocus('plsongs', uris, idx, PL_MORE);
                  } else if (snap.local && snap.local.length && res && Array.isArray(res.local_tracks)) {
                    const lKeys = res.local_tracks.map((t) => String(t.id));
                    const first = [...snap.local].sort((a, b) => a.index - b.index)[0];
                    const idx = !first ? -1 : lKeys[first.index] === String(first.track_id) ? first.index : lKeys.indexOf(String(first.track_id));
                    if (idx >= 0) targetFocus = plSongFocus('pllocal', lKeys, idx, 'button[data-lrm]');
                  }
                  if (targetFocus) plHolds.set(targetPlId, { id: targetPlId, after: plDraws + 1, focus: targetFocus, from: targetFocus });
                }
                await render();
                if (hadToastFocus && !act.acted() && lostFocus()) {
                  const fall = $('#plmore', main) || $('#plsongs .section-head h3', main);
                  if (fall) { if (fall.tagName === 'H3') focusPage(fall); else fall.focus({ preventScroll: true }); }
                }
              } else if (state.view === 'playlists') {
                render();
              }

              const syncedPending = !!(res && res.summary && res.summary.synced === false && (isListener() || phoneMode() || (res.summary.visibility === 'public' && !!state.pubkyUser)));
              const pendingNote = isOffline() ? ' (sent to your node when it is back)' : syncedPending ? (phoneMode() ? ' (on this phone until your homeserver answers)' : ' (on this node until your homeserver answers)') : '';
              if (failed.length && !restored && !already) {
                const fn = titleForFailure(failed[0]);
                const who = failed.length === 1 && fn ? `“${fn}” ` : failed.length > 1 ? `${countOf(failed.length, noun)} ` : '';
                const why = failed[0].reason ? `: ${failed[0].reason}` : '';
                toast(`Couldn’t put ${who}back${why}`, 'error');
              } else if (failed.length) {
                const fn = titleForFailure(failed[0]);
                const who = failed.length === 1 && fn ? `“${fn}”` : countOf(failed.length, noun);
                const why = failed[0].reason ? ` (${failed[0].reason})` : '';
                const putTxt = restored ? (restored === 1 && singleTitle ? `Put “${singleTitle}” back` : `Put ${countOf(restored, noun)} back`) : 'Already back in this collection';
                toast(`${putTxt}; couldn’t put ${who} back${why}`, 'warn');
              } else if (already && !restored) {
                toast(already === 1 && totalItems === 1 && singleTitle ? `“${singleTitle}” is already back in this collection` : 'Already back in this collection');
              } else if (already) {
                const putTxt = restored === 1 ? '1' : countOf(restored, noun);
                toast(`Put ${putTxt} back (${already} already there)` + pendingNote);
              } else if (restored) {
                const msg = restored === 1 && totalItems === 1 && singleTitle ? `Put “${singleTitle}” back` : `Put ${countOf(restored, noun)} back`;
                toast(msg + pendingNote);
              }
            } catch (e) {
              if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; } else toastDone(waitMsg);
              if (heldHere) releaseHoldUi();
              if (e && e.status === 404) {
                if (onHere()) {
                  await render();
                  if (hadToastFocus && !act.acted() && lostFocus()) { const b = $('[data-back]', main); if (b) b.focus({ preventScroll: true }); }
                }
                toast(`Couldn’t put ${whatText} back: this collection isn’t here any more`, 'error');
                return;
              }
              const needsConnect = !!(e && e.status === 409 && e.body && e.body.needs_connect);
              const retryable = !needsConnect && (!e || !e.status || e.status === 0 || e.status === 408 || e.status === 429 || e.status >= 500);
              const retryAfterHdr = e && e.retryAfterMs ? e.retryAfterMs : 0;
              const nextRetryAt = retryAfterHdr ? Date.now() + retryAfterHdr : 0;
              const ub = toast(`Couldn’t put ${whatText} back: ${e.message}`, 'error', retryable ? {
                label: 'Try again',
                run: () => restoreCollectionItems(targetPlId, snap, { ...opts, opId, retryAt: nextRetryAt }),
              } : null);
              if (hadToastFocus && !act.acted()) {
                if (ub) focusUndo(ub);
                else if (onHere() && lostFocus()) {
                  const fb = $('.selbar [data-sel="cancel"]') || $('#plmore', main) || $('[data-back]', main);
                  if (fb) fb.focus({ preventScroll: true });
                }
              }
            } finally {
              if (heldHere) releaseHoldUi();
              act.stop();
            }
          };
          const collectionUndoToast = (targetPlId, snap, msg, opts = {}) => {
            if (!canUndoCollection()) {
              if (opts.fallbackToast || opts.kind) toast(msg, opts.kind || '');
              return null;
            }
            const opId = `cr-${Date.now()}-${state.plRestoreSeq = (state.plRestoreSeq || 0) + 1}`;
            return toast(msg, opts.kind || '', {
              label: 'Undo',
              run: () => restoreCollectionItems(targetPlId, snap, { ...opts, opId }),
            });
          };
          // Multi-select Remove deletes rows highest-index first so positions stay valid, then offers one Undo.
          const removePlSelect = (kind, makeSnap) => (idx, tf, noun) => plWrite(plId, async (signal) => {
            const removedIdx = [];
            let partialErr = null;
            try {
              for (const k of idx) {
                try {
                  await api('DELETE', `/playlists/${d.summary.id}/${kind}/${k}`, undefined, { signal });
                  removedIdx.push(k);
                } catch (er) {
                  partialErr = er;
                  break;
                }
              }
              if (!removedIdx.length && partialErr) throw partialErr;
              const snap = makeSnap(removedIdx);
              if (partialErr) {
                const msg = `Removed ${removedIdx.length} of ${idx.length} ${noun || 'songs'}${partialErr.message ? ` (${partialErr.message})` : ''}`;
                collectionUndoToast(d.summary.id, snap, msg, { kind: 'error', noun, fallbackToast: true });
              } else {
                collectionUndoToast(d.summary.id, snap, `Removed ${countOf(idx.length, noun || 'songs')}`, { noun, fallbackToast: true });
              }
            } finally { clearPlPf(); }
          }, null, tf);
          enableSelect($('#plsongs'), songs, { keys: d.playlist.items.map((it) => it.uri), held: () => plHeld(plId), play: playPlSelect, remove: removePlSelect('items', (removedIdx) => {
            const removedSet = new Set(removedIdx);
            const keptCounts = new Map();
            d.playlist.items.forEach((it, j) => {
              if (!removedSet.has(j)) keptCounts.set(it.uri, (keptCounts.get(it.uri) || 0) + 1);
            });
            return {
              items: removedIdx.map((k) => {
                const it = d.playlist.items[k];
                return it ? { index: k, uri: it.uri, added_at: it.added_at, source: it.source || null, after_copies: keptCounts.get(it.uri) || 0, title: titleOfPlItem(it, songs[k]) } : null;
              }).filter(Boolean),
              local: [],
            };
          }) });
          // (a song on this node only that is identified joins the Songs card with the next read, so the songs
          // after it move up a place: no change by place until then, plWrite. The focus follows the song)
          const identifyLocal = async (k) => {
            const done = await whichSong(d.local_tracks[k]); if (!done) return;
            toast(`Identified: ${songTitle(done)}`); clearPlPf();
            if (state.view !== 'playlist' || state.viewArg !== plId) return;
            const at = document.activeElement; // (the ⋯ the dialog gave the focus back to; not where they went since)
            const uri = trackHasId(done) && at && at.matches(`#pllocal [data-smore="${k}"]`) ? uriOf('song', trackPageId(done)) : null;
            const uris = d.playlist.items.map((it) => it.uri);
            return plWrite(plId, async () => {}, uri ? plSongFocus('plsongs', [...uris, uri], uris.length, PL_MORE) : null);
          };
          const removePlLocalSelect = (idx, tf, noun) => plWrite(plId, async (signal) => {
            const items = idx.map((k) => {
              const t = d.local_tracks[k];
              return t && t.id != null ? { index: k, track_id: t.id } : null;
            }).filter(Boolean);
            if (!items.length) return;
            if (items.length !== idx.length) throw new Error('Some selected songs cannot be removed yet');
            try {
              const res = await api('POST', `/playlists/${d.summary.id}/local/remove`, { list_hash: localListHash(d.local_tracks), items }, { signal });
              const removed = Array.isArray(res && res.removed) ? res.removed : [];
              if (removed.length) {
                const snap = {
                  items: [],
                  local: removed.map((r) => ({
                    index: r.index,
                    track_id: r.track_id,
                    after_copies: r.after_copies,
                    title: r.title || 'this song',
                  })),
                };
                collectionUndoToast(d.summary.id, snap, `Removed ${countOf(removed.length, noun || 'songs')}`, { noun, fallbackToast: true });
              }
            } finally { clearPlPf(); }
          }, null, tf);
          if (localSongs.length) {
            bindSongRows($('#pllocal'), localSongs, { identify: identifyLocal });
            enableSelect($('#pllocal'), localSongs, { keys: localKeys, held: () => plHeld(plId), ...(canBatchRemoveLocal() ? { remove: removePlLocalSelect } : {}) });
          }
          // (the last one there: to the Songs card's last song that shows, its ⋯)
          $$('[data-lrm]', main).forEach((b) => b.onclick = (e) => {
            e.stopPropagation();
            const keys = d.playlist.items.map((it) => it.uri);
            const k = Number(b.dataset.lrm);
            const t = d.local_tracks[k];
            const title = (t && t.title) || 'this song';
            const afterCopies = t ? d.local_tracks.filter((x, j) => j !== k && x.id === t.id).length : 0;
            const snap = t ? { items: [], local: [{ index: k, track_id: t.id, after_copies: afterCopies, title }] } : { items: [], local: [] };
            return plWrite(plId, async (signal) => {
              await api('DELETE', `/playlists/${d.summary.id}/local/${k}`, undefined, { signal });
              if (snap.local.length) collectionUndoToast(d.summary.id, snap, `Removed “${title}”`);
            }, document.activeElement === b ? plNextFocus('pllocal', localKeys, k, 'button[data-lrm]') || plSongFocus('plsongs', keys, keys.length - 1, PL_MORE) : null);
          });
          // Cards (web pages, posts) play nowhere: Play and Shuffle play the songs around them
          const playable = (list) => list.filter((t) => !t.unavailable && !t.card);
          // In this browser only a library song or a stream plays: a row with neither (a Spotify
          // Connect pick, a song still being found) is left out and said, as the list's Play does,
          // never played alone in place of the rest (review of #258); a zone (Shuffle on a speaker) keeps them, as before.
          // `how` 'next' or 'end': the ⋯ menu's Play next / Add to queue, the same songs into the queue
          // (before, they queued only the synced songs: none On this node only, and no listener's album)
          const playAll = async (shuffle, anchorEl, how = 'replace') => {
            const gen = navGen;
            const add = how === 'next' || how === 'end';
            // (an add asks for no shuffle mode: the speaker's Shuffle stays as it is meanwhile, withTurn)
            const mode = add ? {} : { shuffle };
            // A listener's: what the library has of each item, albums as their songs, on any zone
            // (its turn taken first, so switching zones or starting a newer Play meanwhile behaves as on shared collections)
            if (mine) {
              return takeTurn({ ...mode, gen, how }, async (o) => {
                if (!onBrowser(o) && !needZone(zoneOf(o), { play: true, gen: o.gen, ref: o.ref })) return false;
                // (an add only has the time limit: nothing says it is starting, readWait)
                const ls = linkPageSignal(o.turn && o.turn.signal, !onBrowser(o));
                const rw = readWait(zoneOf(o), o.shuffle ? '' : d.summary.name || '', ls.signal, 20, add);
                try {
                  const { songs: list, out } = await listenerSongs(d, rw.signal, rw.read, dLibGen);
                  // (a Play pressed meanwhile calls off an older Play, not an add: as a row's, playPlRow)
                  if (!add && overtaken(o.ask)) return false;
                  if (!list.length) { toast('None of its songs is in this library', 'error'); return false; }
                  // (an add says it in its own toast: "2 songs added (1 item not in this library left out)")
                  const left = out ? `${countOf(out, 'items')} not in this library` : '';
                  if (left && !add) toast(`${left}; left out of the queue`);
                  rw.keep();
                  return await playSongs(list, 0, how, null, anchorEl, undefined, add && left ? { ...o, leftOut: left } : o);
                } catch (e) {
                  if (e && e.name !== 'AbortError' && (add || !overtaken(o.ask))) { if (o.ref) o.ref.zoneRefused = true; toast(e.message, 'error'); }
                  return false;
                } finally { ls.stop(); rw.drop(); }
              });
            }
            const wait = pfPending;
            const needAlbums = (d.entries || []).some((e) => e && e.kind === 'album' && e.album && e.album.id != null);
            const runOwner = async (o) => {
              const cancelOnLeave = !onBrowser(o);
              let useSongs = songs;
              if (wait) {
                let resolved;
                try { resolved = await waitPf(o.turn && o.turn.signal, cancelOnLeave); }
                catch (e) { if (e && e.name !== 'AbortError' && (add || !overtaken(o.ask))) { if (o.ref) o.ref.zoneRefused = true; toast(e.message, 'error'); } return false; }
                if ((cancelOnLeave && o.gen !== navGen) || (!add && overtaken(o.ask))) return false;
                const usePf = resolved && (!resolved.items || fitsList(resolved) || pfAfterRead || pfReread) ? resolved : null;
                useSongs = songsOf(usePf, false);
              }
              let albums = new Map();
              let missingAlbums = 0;
              const finishOwner = () => {
                const expanded = useSongs.flatMap((t, k) => {
                  const e = d.entries && d.entries[k];
                  if (e && e.kind === 'album' && e.album && e.album.id != null) {
                    const ts = albums.get(e.album.id) || [];
                    if (!ts.length) missingAlbums += 1;
                    return ts.map(albumSongItem);
                  }
                  return !t.unavailable && !t.card ? [t] : [];
                });
                const all = [...expanded, ...localSongs];
                const list = onBrowser(o) ? all.filter((t) => t.track_id != null || t.uri) : all;
                const out = all.length - list.length;
                if (!list.length) {
                  return toast(out ? `${countOf(out, 'songs')} ${out === 1 ? 'plays' : 'play'} only elsewhere; nothing here plays ${hereIn()}` : (missingAlbums ? 'None of its songs is in this library' : 'Nothing here plays on your services'), 'error');
                }
                if (out && !add) toast(`${countOf(out, 'songs')} left out of ${hereName().toLowerCase()}'s queue: ${out === 1 ? 'it plays' : 'they play'} only elsewhere`);
                return playSongs(list, 0, how, null, anchorEl, undefined, add && out ? { ...o, leftOut: `${countOf(out, 'songs')} that ${out === 1 ? 'plays' : 'play'} only elsewhere` } : o);
              };
              if (!needAlbums) return finishOwner();
              if (!onBrowser(o) && !needZone(zoneOf(o), { play: true, gen: o.gen, ref: o.ref })) return false;
              const ls = linkPageSignal(o.turn && o.turn.signal, cancelOnLeave);
              const rw = readWait(zoneOf(o), o.shuffle ? '' : d.summary.name || '', ls.signal, 20, add);
              try {
                albums = await readCollectionAlbums(d, rw.signal, rw.read, dLibGen);
                if ((cancelOnLeave && o.gen !== navGen) || (!add && overtaken(o.ask))) return false;
                rw.keep();
                return await finishOwner();
              } catch (e) {
                if (e && e.name !== 'AbortError' && (add || !overtaken(o.ask))) toast(e.message, 'error');
                return false;
              } finally { ls.stop(); rw.drop(); }
            };
            if (!wait && !needAlbums) return runOwner({ ...mode, gen });
            return holdPlaySpin(anchorEl, () => takeTurn({ ...mode, gen, how }, runOwner));
          };
          $('#plplay').onclick = (e) => (isBrowser() ? playAll(false, e.currentTarget) : playPlaylist(d.summary.id));
          if (songsHere) stickyHead(d.summary.name, (el) => (isBrowser() ? playAll(false, el) : playPlaylist(d.summary.id)));
          { const sh = $('#plshuffle'); if (sh) sh.onclick = (e) => playAll(true, e.currentTarget); }
          $('#plzone').onclick = (e) => { const pz = e.currentTarget; playOnMenu(pz, () => (!songsHere ? null : isBrowser() ? playAll(false, pz) : playPlaylist(d.summary.id))); };
          {
            const pw = state.plPlayWait;
            if (pw && pw.id === plId && pw.gen === navGen) {
              const j = pw.song == null ? -1 : plPlaceOf(d.playlist.items.map((it) => it.uri), pw.song, pw.copy);
              const wb = pw.song == null ? $(pw.sel, main) : j < 0 ? null : $(`#plsongs [data-srow="${j}"] ${pw.sel}`.trim(), main);
              if (wb && !BUSY.has(wb)) {
                busy(wb, () => pw.p.catch(() => {}), { type: 'redrawn', at: pw.at });
              }
            }
          }
          // Name and description (second review: a playlist couldn't be renamed or described)
          const editField = async (key, label, value) => {
            let saved = false; let closed = false; let act = null; const gen = navGen; // (act: a click or key of theirs once the dialog is closed)
            const here = () => state.view === 'playlist' && state.viewArg === plId;
            const refresh = async () => {
              await askPlaylists().catch(() => {});
              if (!here()) return; await render();
              // (a description emptied with its Edit takes its section away, and Edit with it: the
              // focus goes on to the collection's ⋯, where Add a description… is, not to the page)
              if (here() && gen === navGen && !(act && act.acted()) && lostFocus() && (key === 'description' || keyedLast)) { const to = (key === 'description' && $('#pldesc')) || $('#plmore'); if (to) to.focus({ preventScroll: true }); }
              if (act) act.stop();
            };
            await choiceDialog({
              title: key === 'name' ? 'Rename collection' : 'Collection description',
              field: { label, value: value || '' },
              choices: [{ label: 'Save', value: 'save', primary: true }],
              onPick: async ({ text, focusField }) => {
                if (key === 'name' && !text) { toast('Give the collection a name', 'error'); focusField(); return false; }
                await api('PUT', `/playlists/${d.summary.id}`, { [key]: text });
                // (in the kept list too: Add to collection… names it right, also when the list can't be read again)
                editPlaylists((l) => l.map((p) => (p.id === d.summary.id ? { ...p, [key]: text } : p)));
                saved = true; toast(key === 'name' ? `Renamed to “${text}”` : 'Description saved');
                if (closed) await refresh(); // (cancelled while it was saved)
              },
            });
            closed = true; act = watchAct(); if (saved) await refresh();
          };
          const pd = $('#pldesc'); if (pd) pd.onclick = () => editField('description', 'Description', d.playlist.description);
          const copyLink = (whoKey = sharer) => {
            const key = typeof whoKey === 'string' ? whoKey : (whoKey && (whoKey.pubky || whoKey.key)) || '';
            if (!key) return;
            const t = `pubky://${key.replace(/^pubky/, '')}/pub/social/v1/posts/${d.summary.id}`;
            return copyWithToast(t);
          };
          const finishDelete = async () => {
            if (popPending) await popPending;
            if (state.view === 'playlist' && state.viewArg === plId) {
              if (navDepth > 0 && (history.state?.fromPath === '/playlists' || history.state?.fromPath === '/collections')) {
                goBack('playlists');
              } else {
                await setView('playlists', undefined, 'replace');
                if (keyedLast && state.view === 'playlists' && lostFocus()) focusPage();
              }
            } else if (state.view === 'playlists') {
              render();
            }
          };
          const deleteCollection = async (keepDlg = false) => {
            if (plBusy.has('del:' + plId)) { toast('Still deleting this collection…', 'wait'); return false; }
            plBusy.add('del:' + plId);
            try {
              let kept = false;
              await api('DELETE', `/playlists/${d.summary.id}`, undefined, { onHeaders: (hdr) => { kept = hdr.get('x-public-kept') === '1'; } });
              editPlaylists((l) => l.filter((p) => p.id !== d.summary.id)); // (Add to collection… lists these)
              // (names the collection, as Created “…” and Renamed to “…” do: Delete can finish after you
              // have moved on to another page)
              const gone = d.summary.name ? `Deleted “${d.summary.name}”` : 'Collection deleted';
              toast(kept ? `${gone}; its public copy goes ${mine ? 'once your homeserver answers' : 'on the next sync'}` : gone);
              return true;
            } catch (er) {
              if (!keepDlg) toast(er.message, 'error');
              else throw er;
              return false;
            } finally { plBusy.delete('del:' + plId); }
          };
          const plTagAi = $('#pltagai');
          if (plTagAi) plTagAi.onclick = () => openTagProposalsDialog([...songs, ...(mine ? [] : localSongs)], {
            scope: 'collection',
            title: d.summary.name,
            onApplied: () => { if (state.view === 'playlist' && state.viewArg === plId) render(); },
            onUndo: () => { if (state.view === 'playlist' && state.viewArg === plId) render(); },
          });
          const pm = $('#plmore');
          // (a public collection's Pubky link is copied from the Share button's menu, its one place: ⋯ has this node's
          // page's Copy link, and two copy items with one icon read as the same job twice)
          const pmOpts = () => ({ kind: 'playlist', title: d.summary.name, songs: [...songs, ...localSongs], noPlay: !songsHere, path: `/playlist/${encodeURIComponent(d.summary.id)}`, dl: { kind: 'playlist', id: d.summary.id, online: songs.filter((t) => t.track_id == null && !t.card).length }, extra: [{ label: 'Rename…', icon: 'notes', own: true, run: () => editField('name', 'Name', d.summary.name) }, { label: d.playlist.description ? 'Edit description…' : 'Add a description…', icon: 'notes', own: true, run: () => editField('description', 'Description', d.playlist.description) },
            { label: 'Delete collection…', icon: 'trash', own: true, out: true, run: async () => {
              if (plBusy.has('del:' + plId)) { toast('Still deleting this collection…', 'wait'); return; }
              let deleted = false; let closed = false;
              const ok = await choiceDialog({
                title: 'Delete this collection?',
                text: `“${d.summary.name}” goes from ${phoneMode() ? 'this phone' : 'this node'}${toHomeserver() ? ' and your homeserver' : ''}. The songs stay where they are.`,
                choices: [{ label: 'Delete', value: true, primary: true, danger: true }],
                onPick: async () => { if (!(await deleteCollection(true))) return false; deleted = true; if (closed) finishDelete(); },
              });
              closed = true;
              if (ok && deleted) finishDelete();
            } }],
            // (Play next / Add to queue: what Play plays, playAll)
            playNone: (how, b) => playAll(false, b, how) });
          pm._itemMenuOpts = pmOpts;
          pm.onclick = (e) => itemMenu(e.currentTarget, pmOpts());
          // (Remove chosen from the keyboard in the row's ⋯ menu, as phones offer it: the menu gave the
          // focus back to that ⋯, so it goes on to the next song's ⋯, a card's if that one is a card)
          const viaMenu = (b) => { const fa = document.activeElement; const row = b.closest('[data-srow]'); return keyedLast && fa && row && row.contains(fa) && fa.matches('button[data-smore], button[data-cmore]'); };
          // (the Songs card's last song: on to the first song on this node only, its ⋯)
          $$('[data-rm]', main).forEach((b) => b.onclick = (e) => { e.stopPropagation(); const keys = d.playlist.items.map((it) => it.uri); const k = Number(b.dataset.rm); const hid = new Set($$('#plsongs [data-srow].filtered', main).map((row) => Number(row.dataset.srow))); const kb = document.activeElement === b; const menu = !kb && viaMenu(b);
            const onward = () => (localKeys.length ? plSongFocus('pllocal', localKeys, 0, PL_MORE) : null);
            const next = kb ? plNextFocus('plsongs', keys, k, 'button[data-rm]', undefined, hid) || onward() : menu ? plNextFocus('plsongs', keys, k, 'button[data-smore]', 'button[data-cmore]', hid) || onward() : null;
            const it = d.playlist.items[k];
            const title = titleOfPlItem(it, songs[k]);
            const afterCopies = it ? d.playlist.items.filter((x, j) => j !== k && x.uri === it.uri).length : 0;
            const snap = it ? { items: [{ index: k, uri: it.uri, added_at: it.added_at, source: it.source || null, after_copies: afterCopies, title }], local: [] } : { items: [], local: [] };
            return plWrite(plId, async (signal) => {
              await api('DELETE', `/playlists/${d.summary.id}/items/${k}`, undefined, { signal });
              clearPlPf();
              if (snap.items.length) collectionUndoToast(d.summary.id, snap, title ? `Removed “${title}”` : 'Removed from collection');
            }, next); });
          // A held Enter or Space acts once: the focus handed on to the next song's × or ⋯ (either
          // box) doesn't go on removing songs or open that song's menu (as Identify's Bring back all;
          // a menu or dialog it opens ignores the repeats itself)
          $$('#plsongs, #pllocal', main).forEach((box) => box.onkeydown = (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target.closest('button[data-rm], button[data-lrm], button[data-smore], button[data-cmore]')) e.preventDefault(); });
          // (pressed from the keyboard, the focus follows the song to its new place, so a second
          // press moves it on rather than moving the song that took its place back; not when the
          // focus went elsewhere while the move was saved; the list that ends the hold takes it there, heldFocus)
          const pmove = (i2, j2) => { const uris = d.playlist.items.map((it) => it.uri); if (j2 < 0 || j2 >= uris.length) return; const [u] = uris.splice(i2, 1); uris.splice(j2, 0, u); const from = document.activeElement; const had = from && from.matches('#plsongs [data-pup], #plsongs [data-pdown]') ? (j2 < i2 ? 'pup' : 'pdown') : null; const other = had === 'pup' ? 'pdown' : 'pup'; return plWrite(plId, async (signal) => { await api('PUT', `/playlists/${d.summary.id}`, { uris }, { signal }); clearPlPf(); }, had ? plSongFocus('plsongs', uris, j2, `button[data-${had}]`, `button[data-${other}]`) : null); };
          $$('[data-pup]', main).forEach((b) => b.onclick = (e) => { e.stopPropagation(); pmove(Number(b.dataset.pup), Number(b.dataset.pup) - 1); });
          $$('[data-pdown]', main).forEach((b) => b.onclick = (e) => { e.stopPropagation(); pmove(Number(b.dataset.pdown), Number(b.dataset.pdown) + 1); });
          // Source chip → every source this song has here, plus Auto; picking one pins it.
          const pin = (k, body, msg) => plWrite(plId, async (signal) => { await api('PUT', `/playlists/${d.summary.id}/items/${k}/source`, body, { signal }); clearPlPf(); toast(msg); });
          $$('[data-psrc]', main).forEach((b) => b.onclick = (e) => {
            e.stopPropagation(); const k = Number(b.dataset.psrc); const t = songs[k]; const pinnedNow = t.pinned || t.pinLost;
            const opts = rankSvc([...(t.sources || [])], (x) => x.service).sort((a, b) => (b.available ? 1 : 0) - (a.available ? 1 : 0)).map((x) => ({ label: x.name, note: x.available ? x.label.replace(/^[^·]*·\s*/, '') || null : x.mode === 'preview' ? '30 s previews only' : 'not connected', svc: x.service, on: t.pinned && x.chosen, disabled: !x.available, run: () => pin(k, { service: x.service, uri: x.url || null }, `Pinned to ${x.name}`) }));
            showMenu(b, [{ title: t.unavailable ? t.unavailable : 'Play this song from' }, { label: 'Auto (follow your Settings)', icon: 'shuffle', on: !pinnedNow, note: t.plays && !pinnedNow ? `now: ${srcName(t.plays.service)}` : null, run: () => pin(k, { service: null }, 'Follows your Settings again') }, ...opts,
              ...(t.connect && t.connect.length ? [{ label: `Connect ${t.connect.map((c) => SERVICE_NAMES[c] || c).join(' or ')}`, icon: 'plus', run: () => setView('sources', connectArg(t.connect)) }] : []),
              ...(t.id ? [{ label: 'Find another version', icon: 'disc', run: () => setView('item', { kind: 'song', id: t.id }) }] : [])]);
          });
          const visKey = 'vis:' + plId;
          const visBusy = () => plBusy.has(visKey);
          const applyVis = async (nextPub, r, was, act, gen, { note = null, to = null } = {}) => {
            const rSum = (r && r.summary) || {};
            toast(
              note
                || (phoneMode()
                  ? (nextPub ? 'Sharing on Pubky' : 'Making private')
                  : nextPub
                    ? 'Shared' + (rSum.synced ? '' : mine ? ' once your homeserver answers' : ' on the next sync')
                    : rSum.synced
                      ? 'Private again: the public copy is removed'
                      : rSum.public_kept
                        ? 'Private on this node; the public copy goes ' + (mine ? 'once your homeserver answers' : 'on the next sync')
                        : 'Private again: the public copy is removed' + (mine ? ' once your homeserver answers' : ' on the next sync')),
            );
            if (phoneMode()) {
              applyPlInfo(await readPlInfo());
            }
            if (state.view === 'playlist' && state.viewArg === plId) {
              await render();
              if (was && !act.acted() && gen === navGen && state.view === 'playlist' && state.viewArg === plId && lostFocus()) {
                const target = (to && $(to, main)) || $('#plshare', main) || $('[data-failed] [data-retry]', main);
                if (target) target.focus({ preventScroll: true });
              }
            }
          };
          const saveVis = async (nextPub, keepOnOk = false, onLock = null) => {
            if (visBusy()) { toast('Still updating sharing…', 'wait'); return null; }
            let ok = false;
            plBusy.add(visKey);
            if (onLock) onLock(true);
            try {
              const res = await api('PUT', `/playlists/${d.summary.id}/visibility`, { public: nextPub });
              if (res && res.summary) editPlaylists((l) => l.map((p) => (p.id === d.summary.id ? { ...p, ...res.summary } : p)));
              homeCache.clear();
              ok = true;
              return res;
            } finally {
              if (!(ok && keepOnOk)) {
                plBusy.delete(visKey);
                if (onLock) onLock(false);
              }
            }
          };
          const setVis = async (nextPub, had = false) => {
            const gen = navGen;
            const was = had || document.activeElement === $('#plshare', main);
            const act = watchAct(was, 'dialog');
            let locked = false;
            try {
              const r = await saveVis(nextPub, true, (v) => { locked = v; });
              if (r) await applyVis(nextPub, r, was, act, gen);
            } catch (e) { toast(e.message, 'error'); } finally { if (locked) plBusy.delete(visKey); act.stop(); }
          };
          const askPubkyAccount = async (forTag = false, needShare = false) => {
            const gen = navGen;
            if (!mine && state.pubkyUser === undefined) {
              toast(`Couldn’t check your Pubky sign-in: ${phoneMode() ? 'this phone' : 'the node'} didn’t answer. Try again in a moment.`, 'error');
              return false;
            }
            const go = await choiceDialog({
              title: needShare ? (forTag ? `Share “${d.summary.name}” to tag it?` : `Share “${d.summary.name}”?`) : `Sign in to tag “${d.summary.name}”?`,
              text: `${needShare ? 'You aren’t signed in to Pubky yet, so there is nowhere to share it from.' : 'You aren’t signed in to Pubky yet, so you can’t add public tags yet.'} Sign in with Pubky Ring first (Settings › Account)${needShare || !d.summary.synced ? `; the collection stays on this ${phoneMode() ? 'phone' : 'node'} until then` : ''}.`,
              choices: [{ label: 'Open Account', value: 'accounts', primary: true }],
            });
            if (gen === navGen && state.view === 'playlist' && state.viewArg === plId && go === 'accounts') {
              setView('settings', 'accounts');
              return true;
            }
            return false;
          };
          const askShare = async (forTag = false, onConfirm = null) => {
            const gen = navGen;
            const who = mine ? sharer : await pubkyUser();
            if (gen !== navGen || state.view !== 'playlist' || state.viewArg !== plId) return null;
            if (!who) { await askPubkyAccount(forTag, true); return null; }
            let closed = false; let confirmed = null;
            const go = await choiceDialog({
              title: forTag ? `Share “${d.summary.name}” to tag it?` : `Share “${d.summary.name}”?`,
              text: forTag
                ? 'Tags on Pubky are public, so this collection must be public first. You can make it private again at any time.'
                : (mine ? 'A public copy goes to your homeserver' : 'A public copy goes to your homeserver with the next sync (in a few minutes)') + ': the songs and their order, never audio. Anyone with the link can open it, and people on Pubky can find it. You can make it private again at any time.',
              choices: [{ label: forTag ? 'Share & tag' : 'Share', value: 'share', primary: true }],
              onPick: onConfirm ? async () => { confirmed = await onConfirm(() => closed); if (!confirmed) return false; } : undefined,
            });
            closed = true;
            if (gen !== navGen || state.view !== 'playlist' || state.viewArg !== plId) return null;
            return go === 'share' ? (onConfirm ? { who, res: confirmed } : who) : null;
          };
          // Keep activity watch and vis lock alive until PUT /visibility and its follow-up redraw settle when dismissed early.
          const startAskShare = (forTag, was, act, gen, visOpts = {}) => {
            let pending = null;
            let settled = false;
            let locked = false;
            const run = askShare(forTag, (isClosed) => {
              settled = false;
              pending = (async () => {
                const res = await saveVis(true, true, (v) => { locked = v; });
                if (isClosed() && res) {
                  const opts = forTag && !(res.summary && res.summary.synced)
                    ? { note: phoneMode() ? 'Sharing on Pubky. You can tag it once synced.' : 'Shared. You can tag it once your homeserver has it.', ...visOpts }
                    : visOpts;
                  await applyVis(true, res, was, act, gen, opts);
                }
                return res;
              })().finally(() => { settled = true; });
              return pending;
            });
            const release = () => { if (locked) { locked = false; plBusy.delete(visKey); } };
            const stop = () => {
              if (pending && !settled) pending.catch(() => {}).finally(() => { release(); act.stop(); });
              else { release(); act.stop(); }
            };
            return { run, release, stop };
          };
          // One Share button with a plain Private / Public state
          let shBusy = false;
          const sh = $('#plshare'); if (sh) sh.onclick = async () => {
            if (shBusy) return;
            if (visBusy()) { toast('Still updating sharing…', 'wait'); return; }
            shBusy = true;
            try {
              if (!pub) {
                const gen = navGen;
                const was = document.activeElement === sh;
                const act = watchAct(was, 'dialog');
                const turn = startAskShare(false, was, act, gen);
                try {
                  const got = await turn.run;
                  if (got && got.res) await applyVis(true, got.res, was, act, gen);
                } finally { turn.stop(); }
                return;
              }
              showMenu(sh, [
                { title: 'Public on Pubky' },
                ...(sharer ? [{ label: 'Copy Pubky link', icon: 'copy', run: () => copyLink() }] : []),
                { label: 'Make private', icon: 'eye-off', run: () => setVis(false) },
              ]);
            } finally { shBusy = false; }
          };
          const tagsBox = $('#pltags');
          let tagBusy = false;
          const bindTagBtn = () => {
            const tb = $('#pltag', tagsBox); if (!tb) return;
            tb.onclick = async () => {
              if (tagBusy) return;
              if (visBusy()) { toast('Still updating sharing…', 'wait'); return; }
              tagBusy = true;
              const gen = navGen;
              const was = document.activeElement === tb;
              const act = watchAct(was, 'dialog');
              let stopAct = () => act.stop();
              let focusDone = false;
              const restoreTagFocus = () => {
                if (!focusDone && was && !act.acted() && gen === navGen && state.view === 'playlist' && state.viewArg === plId && lostFocus()) {
                  const target = $('#pltag', main) || $('#plshare', main);
                  if (target) target.focus({ preventScroll: true });
                }
              };
              const finishTagRedraw = async (visChanged = false) => {
                if (state.view !== 'playlist' || state.viewArg !== plId) return;
                if (visChanged) plBusy.add('vis:' + plId);
                try {
                  await render();
                  restoreTagFocus();
                } finally {
                  if (visChanged) plBusy.delete('vis:' + plId);
                }
              };
              const runTagDialog = async (targetUri, alwaysRedraw) => {
                let redraw = null;
                try {
                  await openTagDialog({ uri: targetUri }, d.summary.name, {
                    onDone: (ch) => { if (ch || alwaysRedraw) redraw = finishTagRedraw(alwaysRedraw); },
                  });
                  if (redraw) await redraw;
                  else restoreTagFocus();
                } finally {
                  focusDone = true;
                }
              };
              try {
                if (pub) {
                  let targetUri = postUri;
                  if (!targetUri && !mine) {
                    const whoRaw = await pubkyUser();
                    const who = typeof whoRaw === 'string' ? whoRaw : (whoRaw && (whoRaw.pubky || whoRaw.key)) || '';
                    if (gen !== navGen || state.view !== 'playlist' || state.viewArg !== plId) return;
                    if (who) targetUri = `pubky://${who.replace(/^pubky/, '')}/pub/social/v1/posts/${d.summary.id}`;
                  }
                  if (!targetUri) { await askPubkyAccount(true, false); return; }
                  await runTagDialog(targetUri, false);
                  return;
                }
                const turn = startAskShare(true, was, act, gen, { to: '#pltag' });
                stopAct = turn.stop;
                const got = await turn.run;
                const whoRaw = got && got.who;
                const who = typeof whoRaw === 'string' ? whoRaw : (whoRaw && (whoRaw.pubky || whoRaw.key)) || '';
                if (!who || gen !== navGen || state.view !== 'playlist' || state.viewArg !== plId) return;
                const res = got.res;
                if (!(res && res.summary && res.summary.synced)) {
                  await applyVis(true, res, was, act, gen, {
                    note: phoneMode()
                      ? 'Sharing on Pubky. You can tag it once synced.'
                      : 'Shared. You can tag it once your homeserver has it.',
                    to: '#pltag',
                  });
                  return;
                }
                if (phoneMode()) {
                  applyPlInfo(await readPlInfo());
                  if (gen !== navGen || state.view !== 'playlist' || state.viewArg !== plId) return;
                }
                turn.release();
                const newUri = `pubky://${who.replace(/^pubky/, '')}/pub/social/v1/posts/${d.summary.id}`;
                await runTagDialog(newUri, true);
              } catch (e) { toast(e.message, 'error'); } finally { stopAct(); tagBusy = false; }
            };
          };
          bindTagBtn();
          if (pub && postUri && (canTag() || offers('home') || offers('discover')) && tagsBox) {
            const tagsGen = navGen;
            let plTags = [];
            let plPub = { state: 'none', tags: [], faces: {} };
            let plTagsSeq = 0;
            let plUnread = false;
            const drawPlTags = (wantFocusLabel = null, keepAddFocus = false) => {
              if (tagsGen !== navGen || state.view !== 'playlist' || state.viewArg !== plId || !tagsBox.isConnected) return;
              const list = mergeCollectionTags(plTags, plPub.tags);
              const edit = canTag() && !plUnread;
              const hadFocus = tagsBox.contains(document.activeElement);
              tagsBox.innerHTML = `<span class="pill ok" id="plvis">Public</span>${list.map((t) => tagChip(t.label, {
                count: t.count, own: !!t.own,
                ariaLabel: tagCountAria(t.label, { count: t.count, kind: 'collection', own: !!t.own }),
                attrs: `data-pltag-open="${esc(t.key)}"${edit ? ` aria-pressed="${!!t.own}"` : ''}`,
                title: t.own ? 'Your tag · tap to remove' : `${t.count} ${t.count === 1 ? 'person' : 'people'}`,
              })).join('')}${plUnread ? '<span class="muted small">Your tags didn’t load.</span>' : ''}${edit ? `<button type="button" class="ptag ptag-add" id="pltag" aria-label="Add a tag" title="Add a tag: public on your homeserver">${icon('plus')}</button>` : ''}`;
              const refreshPl = async (focusLbl = null) => {
                const seq = ++plTagsSeq;
                let unread = false;
                const [tr2, dr2] = await Promise.all([
                  canTag() ? api('GET', `/tags?uri=${encodeURIComponent(postUri)}`).catch(() => { unread = true; return null; }) : Promise.resolve(null),
                  (offers('home') || offers('discover')) ? api('GET', `/discover/uri?uri=${encodeURIComponent(postUri)}`).catch(() => null) : Promise.resolve(null),
                ]);
                if (tagsGen !== navGen || state.view !== 'playlist' || state.viewArg !== plId || !tagsBox.isConnected || seq !== plTagsSeq) return;
                if (tr2) { plTags = tr2.tags || []; plUnread = false; }
                else if (unread) { plTags = []; plUnread = true; }
                if (dr2) plPub = { state: 'ok', tags: dr2.tags || [], faces: dr2.faces || {} };
                drawPlTags(focusLbl, !focusLbl && hadFocus);
              };
              const openPlSheet = (lbl = null, anchor = null) => openTagSheet({
                title: d.summary.name,
                kind: 'collection',
                groups: [{ scope: 'song', name: 'On this collection', ref: { uri: postUri }, own: canTag() ? plTags : null, unread: plUnread, pub: plPub }],
                canEdit: edit,
                focusLabel: lbl,
                returnFocus: anchor,
                isLive: () => tagsGen === navGen && state.view === 'playlist' && state.viewArg === plId && tagsBox.isConnected,
                fallbackFocus: (unLbl = null) => {
                  const cur = $('#pltags', main);
                  if (!cur) return null;
                  const key = lbl || unLbl;
                  return (key && firstShown(`[data-pltag-open="${CSS.escape(key)}"]`, cur)) || firstShown('[data-pltag-open], #pltag', cur);
                },
                onMutate: () => { plTagsSeq++; return refreshPl(); },
              });
              bindTagLongPress(tagsBox, openPlSheet);
              $$('[data-pltag-open]', tagsBox).forEach((b) => b.onclick = async (e) => {
                const lbl = b.dataset.pltagOpen;
                const entry = list.find((t) => t.key === lbl);
                const delLbl = (entry && entry.own && entry.own.label) || lbl;
                if (!canTag()) { setView('tag', lbl); return; }
                if (plUnread) { toast('Your tags didn’t load yet', 'error'); return; }
                const hasOwn = !!(entry && entry.own);
                const had = document.activeElement === b;
                await busy(b, async () => {
                  if (hasOwn) await api('DELETE', `/tags?uri=${encodeURIComponent(postUri)}&label=${encodeURIComponent(delLbl)}`);
                  else { await api('PUT', '/tags', { uri: postUri, label: lbl }); markTagNoticeSeen(); }
                  plTagsSeq++;
                  plTags = hasOwn ? plTags.filter((t) => cleanTag(t.label) !== lbl) : [...plTags, { label: lbl, synced: true }];
                  invalidateTagCaches();
                  toast(hasOwn ? `Removed #${lbl}` : `Tagged #${lbl}`, '', {
                    label: 'Undo',
                    run: async (had) => {
                      if (hasOwn) await api('PUT', '/tags', { uri: postUri, label: lbl });
                      else await api('DELETE', `/tags?uri=${encodeURIComponent(postUri)}&label=${encodeURIComponent(lbl)}`);
                      plTagsSeq++;
                      invalidateTagCaches();
                      await refreshPl();
                      if (had && tagsGen === navGen && state.view === 'playlist' && state.viewArg === plId && lostFocus() && !document.querySelector('dialog[open]')) {
                        const cur = $('#pltags', main);
                        const nt = cur && (firstShown(`[data-pltag-open="${CSS.escape(lbl)}"]`, cur) || firstShown('[data-pltag-open], #pltag', cur));
                        if (nt) nt.focus({ preventScroll: true });
                      }
                    },
                  });
                  await refreshPl();
                  if (had && lostFocus()) {
                    const nt = $(`[data-pltag-open="${CSS.escape(lbl)}"]`, tagsBox) || $('[data-pltag-open], #pltag', tagsBox);
                    if (nt) nt.focus({ preventScroll: true });
                  }
                }, e).catch(() => {});
              });
              bindTagBtn();
              if ((wantFocusLabel || (keepAddFocus && hadFocus)) && lostFocus()) {
                const nb = (wantFocusLabel && $(`[data-pltag-open="${CSS.escape(wantFocusLabel)}"]`, tagsBox)) || (keepAddFocus && $('#pltag', tagsBox)) || $('[data-pltag-open], #pltag', tagsBox);
                if (nb) nb.focus({ preventScroll: true });
              }
            };
            Promise.all([
              canTag() ? api('GET', `/tags?uri=${encodeURIComponent(postUri)}`).catch(() => { plUnread = true; return null; }) : Promise.resolve(null),
              (offers('home') || offers('discover')) ? api('GET', `/discover/uri?uri=${encodeURIComponent(postUri)}`).catch(() => null) : Promise.resolve(null),
            ]).then(([tr, dr]) => {
              if (tagsGen !== navGen || state.view !== 'playlist' || state.viewArg !== plId || !tagsBox.isConnected || plTagsSeq > 0) return;
              plTags = (tr && tr.tags) || [];
              if (dr) plPub = { state: 'ok', tags: dr.tags || [], faces: dr.faces || {} };
              if (plTags.length || plPub.tags.length || plUnread) drawPlTags();
            }).catch(() => {});
          }
          $$('[data-pfilter]', main).forEach((b) => b.onclick = () => { state.plFilter = b.dataset.pfilter ? { id: plId, key: b.dataset.pfilter } : null; render(); });
          if (phoneMode() && d.summary.synced === false) {
            const syncGen = navGen;
            let tries = 0;
            const bindSyncRetry = () => {
              const btn = $('#plsyncretry', main);
              if (!btn) return;
              const activeRetry = state.plSyncRetry && state.plSyncRetry.id === plId && state.plSyncRetry.gen === syncGen ? state.plSyncRetry : null;
              if (activeRetry && !BUSY.has(btn)) {
                busy(btn, () => activeRetry.p.catch(() => {}), { type: 'redrawn', at: activeRetry.at });
              }
              btn.onkeydown = (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault(); };
              btn.onclick = () => {
                if (state.plSyncRetry && state.plSyncRetry.id === plId && state.plSyncRetry.gen === syncGen) return state.plSyncRetry.p;
                const had = document.activeElement === btn;
                const act = watchAct(had, '#plsyncretry');
                const p = (async () => {
                  try {
                    try {
                      await inAMinute('Pubky sync', 'POST', '/pubky/sync');
                    } catch (e) {
                      if (syncGen === navGen && state.view === 'playlist' && state.viewArg === plId) toast(e.message, 'error');
                    }
                    const [gotInf, cur] = await Promise.all([
                      readPlInfo(),
                      api('GET', `/playlists/${encodeURIComponent(plId)}`).catch(() => null),
                    ]);
                    if (syncGen !== navGen || state.view !== 'playlist' || state.viewArg !== plId) return;
                    if (cur) {
                      if (state.plSyncRetry && state.plSyncRetry.p === p) state.plSyncRetry = null;
                      applyPlInfo(gotInf);
                      await render();
                      if (had && !act.acted() && syncGen === navGen && state.view === 'playlist' && state.viewArg === plId && lostFocus()) {
                        const to = $('#plsyncretry', main) || $('#plshare', main) || $('#plmore', main);
                        if (to) to.focus({ preventScroll: true });
                      }
                    }
                  } finally {
                    act.stop();
                    if (state.plSyncRetry && state.plSyncRetry.p === p) state.plSyncRetry = null;
                  }
                })();
                state.plSyncRetry = { id: plId, gen: syncGen, p, at: Date.now() };
                return p;
              };
            };
            bindSyncRetry();
            // (not under an open menu or dialog, nor while a box, field, or Play/sync press is waiting. A button's focus is no reason
            // to wait: it could stay there for good, and the redraw gives it back)
            const syncHeld = () => !menuEl.hidden || !!$('dialog[open]') || !zonePop.hidden || !qPanel.hidden || !volPop().hidden || !jobPop().hidden
              || (main.contains(document.activeElement) && document.activeElement.matches('input, textarea, select'))
              || !!$('.is-busy', main);
            const applySyncRedraw = async (gotInf) => {
              const retryBtn = $('#plsyncretry', main);
              const hadRetry = !!retryBtn && document.activeElement === retryBtn;
              const act = watchAct(hadRetry, retryBtn);
              try {
                applyPlInfo(gotInf);
                await render();
                if (hadRetry && !act.acted() && syncGen === navGen && state.view === 'playlist' && state.viewArg === plId && lostFocus()) {
                  const to = $('#plsyncretry', main) || $('#plshare', main) || $('#plmore', main);
                  if (to) to.focus({ preventScroll: true });
                }
              } finally { act.stop(); }
            };
            const pollSync = (waitMs) => {
              if (drawStale()) return;
              if (state.plSyncTimer) clearTimeout(state.plSyncTimer);
              const delay = waitMs != null ? waitMs : (tries < 15 ? 2000 : 15000);
              state.plSyncTimer = setTimeout(async () => {
                state.plSyncTimer = null;
                if (drawStale()) return;
                if (syncHeld()) { pollSync(500); return; }
                const [gotInf, cur] = await Promise.all([
                  readPlInfo(),
                  api('GET', `/playlists/${encodeURIComponent(plId)}`).catch(() => null),
                ]);
                if (drawStale()) return;
                const prevErr = state.info && state.info.sync_error;
                const freshInf = gotInf && gotInf.seq > (state.plInfoAns || 0) ? gotInf : null;
                if ((cur && cur.summary && cur.summary.synced) || (freshInf && ((freshInf.inf.sync_error || '') !== (prevErr || '')))) {
                  if (syncHeld()) { pollSync(500); return; } // (asked again then: this answer is old by that time)
                  await applySyncRedraw(freshInf);
                  return;
                }
                if (!cur || !cur.summary || !cur.summary.synced) { tries += 1; pollSync(); }
              }, delay);
            };
            pollSync();
          }
          state.drawnPage = 'playlist'; plShown = { id: plId, uris: d.playlist.items.map((it) => it.uri), local: localKeys }; if (place) place();
          // (after the page's own place: focus they moved elsewhere meanwhile stays there; a song's
          // control goes to that song's row, plFocusOf)
          // One rule wherever the focus is given back, by the draw that ends a change's hold or by one
          // the person didn't cause (a late answer for where the songs play, the source chip then hiding
          // the row): on the same song, the same control (one hidden at this width or disabled, a
          // phone's × or Move up at the top, gives way to `alt`, then to the song's ⋯). A song gone or
          // hidden passes it on to the next song that shows, else the shown one before, as × does
          // (plNextFocus), and there to its ⋯ (a card's), never its row, × or Move: a key already on its
          // way changes no song the person didn't pick. (A row without a ⋯ that takes it is passed over)
          const plFocusIn = (f) => {
            const can = (x) => !!x && !x.disabled && !x.closest('[inert], [hidden]') && x.getClientRects().length > 0 && getComputedStyle(x).visibility !== 'hidden';
            const shown = (id) => $$(`#${id} [data-srow]`, main).filter((row) => row.getClientRects().length);
            // (no song to hand it on to found: never to the page. Its box still shows songs (the whole
            // list replaced at once): the song now at its old place, else the last, its ⋯. None shows
            // any more, another device removing the last song on this node only (the section goes) or
            // the Songs card's last one (it hides): to the other box, as × does, the Songs card's last
            // song that shows, or the first song on this node only, its ⋯)
            const across = () => {
              if (f.song == null) {
                if (!f.after && !isChip(f)) return null;
                const rows = f.box === 'pllocal' ? shown('plsongs') : [];
                const row = rows[rows.length - 1];
                const m = row && $(PL_MORE, row); if (can(m)) return { b: m };
                const loc = f.box !== 'pllocal' && $$('#pllocal [data-smore], #pllocal [data-cmore]', main).find(can); if (loc) return { b: loc };
                const h = $('#plsongs .section-head h3', main); if (can(h)) return { b: h, page: true };
                const more = $('#plmore', main); return can(more) ? { b: more } : null;
              }
              let rows = shown(f.box); let row;
              if (rows.length) { const at = f.was ? plPlaceOf(f.was, f.song, f.copy) : -1; row = rows[Math.min(Math.max(at, 0), rows.length - 1)]; } else { rows = shown(f.box === 'pllocal' ? 'plsongs' : 'pllocal'); row = f.box === 'pllocal' ? rows[rows.length - 1] : rows[0]; }
              const m = row && $(PL_MORE, row); if (can(m)) return { b: m };
              const h = $('#plsongs .section-head h3', main); if (h && h.getClientRects().length) return { b: h, page: true };
              const pm = $('#plmore', main); return can(pm) ? { b: pm } : null;
            };
            const box = $(`#${f.box}`, main); if (!box) return across();
            if (f.song == null) {
              const chip = isChip(f); // (a source chip gone: "N songs", else a song's ⋯)
              let b = $$(f.sel, box)[f.i];
              // (Select on a list of one row by now: it shows again, with the focus, as in keepPlace)
              if (b && !f.alt && b.matches('.selstart.selone') && !b.disabled && !b.closest('[inert]') && b.getClientRects().length > 0) { b.classList.remove('selone'); return { b }; }
              if (!can(b) && f.alt) b = $$(f.alt, box).find(can);
              if (!can(b) && chip) b = $$('.plsummary [data-pfilter]', box).find(can) || $$(PL_MORE, box).find(can);
              if (can(b)) return { b };
              if (!f.after && !chip) return null;
              const loc = $$('#pllocal [data-smore], #pllocal [data-cmore]', main).find(can); if (loc) return { b: loc };
              const h = $('#plsongs .section-head h3', main); if (can(h)) return { b: h, page: true };
              const more = $('#plmore', main); return can(more) ? { b: more } : null;
            }
            const keys = f.box === 'pllocal' ? localKeys : d.playlist.items.map((it) => it.uri);
            let j = plPlaceOf(keys, f.song, f.copy); let gone = false;
            // (the song itself gone, another device removing it: on to the song after it in the list it
            // was in that is still here, else the one before, its ⋯)
            if (j < 0 && f.was) {
              const w = f.was; const at = plPlaceOf(w, f.song, f.copy);
              const near = at < 0 ? [] : [...w.keys()].filter((i) => i > at).concat([...w.keys()].filter((i) => i < at).reverse());
              for (const i of near) { const n = plPlaceOf(keys, w[i], w.slice(0, i).filter((u) => u === w[i]).length); if (n >= 0) { j = n; gone = true; break; } }
            }
            if (j < 0) return across();
            const order = [...keys.keys()].filter((i) => i >= j).concat([...keys.keys()].filter((i) => i < j).reverse());
            for (const i of order) {
              const row = $(`[data-srow="${i}"]`, box); if (!row || !row.getClientRects().length) continue;
              if (i !== j || gone) { const m = $(PL_MORE, row); if (can(m)) return { b: m }; continue; }
              let b = row.matches(f.kind) ? row : $(f.kind, row); if (b === row && row.matches(UNTAGGED)) keyable(row);
              if (!can(b) && f.alt) b = $(f.alt, row); if (!can(b)) b = $(PL_MORE, row);
              if (can(b)) return { b };
            }
            return across();
          };
          const nowhere = () => { const now = document.activeElement; return !now || now === document.body || now === main; };
          if (!pfPending && !pfReadAgain && state.plPfRetry && state.plPfRetry.id === plId && state.plPfRetry.gen === navGen) {
            const r = state.plPfRetry; r.ctl.abort(); state.plPfRetry = null;
            if (!r.acted && nowhere()) {
              const h = $('#plsongs .section-head h3', main);
              const vis = (el) => !!el && el.getClientRects().length > 0;
              const to = $('#pfretry', main) || $('.plsummary [data-pfilter]', main) || (vis(h) ? h : null) || $$('#pllocal [data-smore]', main).find(vis) || (vis($('#plmore', main)) ? $('#plmore', main) : null);
              if (to) { if (to.tagName === 'H3') focusPage(to); else to.focus({ preventScroll: true }); }
            }
          }
          // (a source chip that had the focus before the chips were read again, gone now)
          let chipWas = null;
          if (pfPending && isChip(heldFocus)) { if (nowhere()) keepChip(heldFocus); heldFocus = null; }
          if (!pfPending && !pfReadAgain && !plHolds.has(plId)) { const c = plChipOf(); if (c) { state.plFilterFocus = null; c.act.stop(); if (!c.act.acted() && nowhere()) chipWas = c.f; } }
          const give = heldFocus || (!pfReadAgain && !plHolds.has(plId) && plOwned ? rowWas : null) || chipWas;
          const giveOk = !give || !give.tf || (give.tf.stop(), give.tf.ok());
          // (passed on to another song, or its song moved far up or down the list by another device, it
          // is scrolled into sight when the row it was on was in sight: preventScroll keeps the place
          // otherwise. Not a control of the list itself, a chip: it was never followed)
          if (give && giveOk && nowhere()) {
            const to = plFocusIn(give);
            if (to) { if (to.page) focusPage(to.b); else to.b.focus({ preventScroll: true }); if (give.song != null && (heldFocus ? heldSeen : rowSeen) && !inSight(to.b)) to.b.scrollIntoView({ block: 'nearest', behavior: 'instant' }); }
          }
          if (onPlay && nowhere()) { const pm = $('#plmore', main); if (pm) pm.focus({ preventScroll: true }); }
          break;
        }
