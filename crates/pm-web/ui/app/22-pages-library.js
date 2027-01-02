        case 'home': {
          // Home = mine, unified across node and phone mode (only rows whose source offers it)
          const sourcesDone = ((phoneMode() ? offers('sources') : (can('library') || can('owner_music'))) && !state.sources) ? readHomeSources('home') : Promise.resolve();
          await pubkyUser();
          if (!state.homeLayout) {
            const lays = await loadLayoutPrefs();
            if (state.view !== 'home') return;
            state.homeLayout = lays.home; state.homeSaved = lays.home;
          }
          const lay = state.homeLayout;
          const svcAllowed = (phoneMode() || can('own_play') || can('owner_music')) && offers('service-library');
          const homeDefs = HOME_ROW_DEFS.filter(([k]) => (k !== 'listening' || !phoneMode())
            && (k !== 'collections' || offers('collections'))
            && (!['svc-lists', 'svc-albums', 'svc-new'].includes(k) || svcAllowed));
          const ordered = orderLayoutRows(homeDefs, lay.order || []);
          const rowOf = (k) => homeDefs.find(([x]) => x === k);
          const showRow = (k) => !(lay.hidden || []).includes(k) && !!rowOf(k);
          const localSec = (k, title) => `<section class="section" id="h-${k}" ${homeCount(k, undefined, k === 'forgotten' ? 3 : 4) === 0 ? 'hidden' : ''}><div class="section-head"><h3>${title}</h3></div><div class="hbody">${k === 'forgotten' ? rowSkeleton(homeCount(k, undefined, 3)) : tileSkeleton(homeCount(k))}</div></section>`;
          const colSec = `<section class="section" id="h-collections" ${homeCount('collections', undefined, 0) === 0 ? 'hidden' : ''}><div class="section-head"><h3>Your collections</h3></div><div class="hbody">${tileSkeleton(homeCount('collections', undefined, 4))}</div></section>`;
          const yoursSec = `<section class="section" id="h-yours" ${homeCount('f:yours', undefined, 1) ? 'hidden' : ''}><div class="section-head"><h3>Yours on Pubky</h3><button class="link" data-seeall="yours" ${homeCount('s:yours', undefined, 1) ? '' : 'hidden'}>See all</button></div><div class="hbody"><div class="skeleton" style="height:${homeCount('h:yours', undefined, 120)}px"></div></div></section>`;
          const rowHtml = (k) => {
            const [, title] = rowOf(k);
            if (k.startsWith('svc-')) return svcHomeSec(k, filterNewSvcItems(k, svcHomeKept(k, 'h-') || []), 'h-');
            if (k === 'listening') return '<div id="h-listenwrap"></div>';
            if (k === 'collections') return colSec;
            if (k === 'yours') return yoursSec;
            return localSec(k, title);
          };
          const editPanel = state.homeEdit ? renderLayoutEditor('h-edit', 'Rows on Home', ordered, homeDefs, lay, 'h') : '';
          const visible = ordered.filter(showRow);
          main.innerHTML = pageHead('Home', null, `<button class="btn sm" id="h-ask" ${aiReady() ? '' : 'hidden'}>${icon('ai')} Ask</button><button class="btn ghost sm" id="hedit" aria-pressed="${!!state.homeEdit}">${icon('settings')} Edit Home</button>` + shuffleMineBtn())
            + editPanel + '<div id="h-hsline" hidden></div><div id="h-setup"></div><div id="h-aireview"></div><div id="h-none" hidden></div>'
            + visible.map(rowHtml).join('')
            + `<div class="h-discover-foot"><button class="btn ghost sm" type="button" id="h-discover-link">${icon('search')} Discover more music</button></div>`;
          { const ha = $('#h-ask', main); if (ha) ha.onclick = () => openAskDialog(); }
          mountAiReviewBanner($('#h-aireview', main));
          state.drawnPage = 'home';
          if (state.homeEdit) wireLayoutEditor(main, { id: 'h-edit', view: 'home', defs: homeDefs, ordered, lay, btnPrefix: 'h', editBtnId: 'hedit', stateKey: 'homeLayout', savedKey: 'homeSaved', editKey: 'homeEdit', prefKey: 'home_layout', preserveForeign: true });
          const hedit = $('#hedit');
          hedit.onclick = () => { setLayoutFocus('home', 'editBtn', null, document.activeElement === hedit); state.homeEdit = !state.homeEdit; render(); };
          applyLayoutFocus(main, 'home', 'h', 'hedit', true);
          $('#h-discover-link').onclick = () => setView('search');
          bindShuffleMine(main);

          const here = () => hedit?.isConnected && state.view === 'home';
          const setupDrawn = phoneMode() ? Promise.resolve() : renderSetup().catch((e) => console.error(e));
          if (!phoneMode()) { renderListening(); refreshAlong({ ifIdle: true }); }
          if (!phoneMode() && isListener()) {
            api('GET', '/me/homeserver').then((hs) => {
              const slot = $('#h-hsline', main);
              if (!slot || !here() || !hs) return;
              if (hs.connected && !hs.lost && !hs.older_grant) { slot.hidden = true; slot.innerHTML = ''; return; }
              const msg = hs.lost
                ? 'Your homeserver no longer lets this node in: reconnect to sync bookmarks, collections and listen history.'
                : hs.older_grant
                  ? 'Reconnect your homeserver so your Home layout and listen history sync across devices.'
                  : 'Your bookmarks, collections and listen history sync once you connect your homeserver.';
              const btn = (hs.lost || hs.older_grant) ? 'Approve again' : 'Connect';
              slot.innerHTML = `<p class="muted small" style="margin:0 0 var(--sp-3)">${esc(msg)} <button class="link" type="button" id="h-hsgo">${esc(btn)}</button></p>`;
              slot.hidden = false;
              const goHs = $('#h-hsgo', slot);
              if (goHs) goHs.onclick = async () => { if (await homeserverDialog(!!(hs.lost || hs.older_grant))) { loadFavourites().catch(() => {}); homeCache.clear(); render(); } };
            }).catch(() => {});
          }
          $$('[data-seeall]', main).forEach((b) => b.onclick = () => setView('home-section', { section: b.dataset.seeall, from: 'home' }));

          const rowChecks = [];
          let resolveLocal = null;
          const localWant = ['played', 'added', 'forgotten'].some((k) => visible.includes(k));
          const localReady = localWant ? new Promise((res) => { resolveLocal = res; }) : Promise.resolve();
          const homeDedupReady = (() => {
            if (!visible.includes('svc-new')) return Promise.resolve();
            const ps = [localReady];
            const hasSvcLib = !state.sources || state.sources.some((s) => s.enabled && SVC_LIB.some(([id]) => id === s.id));
            const f = offers('bookmarks') && can('collections') && ensureFavourites();
            if (f) ps.push(f);
            if (svcAllowed && hasSvcLib && !isOffline() && !visible.includes('svc-albums') && !(svcHomeKept('svc-albums') || []).length) {
              const albKey = svcHomeKey('svc-albums');
              ps.push(Promise.all(SVC_LIB.map(([svc]) => svcHomeAsk(svc, 'albums').catch(() => null))).then((lists) => {
                if (albKey !== svcHomeKey('svc-albums')) return;
                const items = interleave(lists.filter(Boolean)).slice(0, 12);
                try { if (items.length) localStorage.setItem(albKey, JSON.stringify(items)); } catch { /* blocked store */ }
              }).catch(() => {}));
            }
            return Promise.all(ps);
          })();
          const svcWait = new Promise((res) => loadSvcHome(main, 'home', visible.filter((k) => k.startsWith('svc-')), res, 'h-', homeDedupReady));
          rowChecks.push(svcWait);

          // Collections row
          if (visible.includes('collections')) {
            const drawCollections = () => {
              const pls = state.playlists || [];
              const el = $('#h-collections .hbody', main);
              if (!el || !here()) return;
              const list = pls.slice(0, 12);
              homeCount('collections', list.length);
              if (!list.length) { el.parentElement.remove(); return; }
              const plCard = (p) => {
                const art = mosaic(p.covers || [], p.name).replace(' aria-hidden="true"', '').replace(/<\/div>$/, () => `<span class="tile-play" data-plplay="${esc(p.id)}" role="button" tabindex="0" title="Play" aria-label="Play ${esc(p.name || 'this collection')}">${icon('play')}</span></div>`);
                return `<div class="tile" data-pl="${esc(p.id)}" tabindex="0" role="button" aria-label="${esc(p.name || 'Collection')}">${art}<div class="t">${esc(p.name)}</div><div class="a">${esc(countOf(p.items || 0, p.tracks_only ? 'songs' : 'items'))}</div></div>`;
              };
              el.innerHTML = `<div class="grid">${list.map(plCard).join('')}</div>`;
              el.parentElement.hidden = false; el.parentElement.classList.add('fadein');
              $$('[data-pl]', el).forEach((t) => { t.onclick = (e) => { if (!e.target.closest('[data-plplay]')) setView('playlist', t.dataset.pl); }; keyAct(t, () => setView('playlist', t.dataset.pl)); });
              $$('[data-plplay]', el).forEach((b) => { b.onclick = (e) => { e.stopPropagation(); return playPlaylist(b.dataset.plplay); }; keyAct(b); });
            };
            rowChecks.push(askPlaylists().then(drawCollections, () => {
              if (!signedOut() && !accountForgotten && (state.playlists || []).length) drawCollections();
              else { const s = $('#h-collections', main); if (s && here()) s.remove(); }
            }));
          }

          // Local + phone library/history rows (played, added, forgotten) + service bookmarks in added
          const svcBookmarkItems = () => (svcHomeKept('svc-tracks') || []).slice(0, 12).map((t) => ({ ...t, _svc: t._svc || t.source, kind: 'track' }));
          const drawMixedRow = (k, items) => {
            const el = $(`#h-${k} .hbody`, main); if (!el || !here()) return;
            const list = items.slice(0, 12);
            homeCount(k, list.length);
            if (!list.length) { el.parentElement.hidden = true; return; }
            const tiles = list.map((x) => ({ id: x.id || '', title: (x.title !== x.uri && x.title) || x.name || (x.uri ? itemName({ uri: x.uri }) : ''), image: x.image || (x.album_id != null ? `/v1/library/albums/${x.album_id}/cover` : null), year: [x.artist || x.creator || x.album_artist, x._svc ? srcName(x._svc) : x.year].filter(Boolean).join(' · ') }));
            el.innerHTML = itemTileGrid(tiles, 'album');
            el.parentElement.hidden = false; el.parentElement.classList.add('fadein');
            bindMixedHomeTiles(el, list, 'album');
          };
          // Show cached service bookmarks in Recently added right away
          if (visible.includes('added')) {
            const cachedSvcBms = svcBookmarkItems();
            if (cachedSvcBms.length) drawMixedRow('added', cachedSvcBms);
          }

          let libHomeCache = null; let libHomeDone = !localWant; let svcBmsLive = svcBookmarkItems();
          const refreshAdded = () => {
            if (!visible.includes('added') || !here()) return;
            const libAdded = (libHomeCache && (libHomeCache.added_items || (libHomeCache.recently_added || []).filter((a) => a.id != null).map((a) => ({ kind: 'album', id: 'lib-' + a.id, album_id: a.id, title: a.title, artist: a.album_artist, year: a.year, image: `/v1/library/albums/${a.id}/cover` })))) || [];
            const mixed = interleave([libAdded, svcBmsLive]);
            if (mixed.length) { drawMixedRow('added', mixed); return; }
            if (libHomeDone && libHomeCache !== null) {
              const el = $('#h-added .hbody', main); if (el) el.parentElement.remove();
              homeCount('added', 0);
            }
          };
          if (visible.includes('added')) {
            rowChecks.push(loadSvcRecentBookmarks((live) => {
              svcBmsLive = (live || []).map((t) => ({ ...t, _svc: t._svc || t.source, kind: 'track' }));
              refreshAdded();
            }));
          }
          const loadLocal = (kept) => api('GET', '/library/home?limit=12').then((h) => {
            if (!here()) return;
            libHomeCache = h || {}; libHomeDone = true;
            state.libAlbumKeys = [
              ...(libHomeCache.recently_added || []).filter((a) => a.id != null).map((a) => normAlbumKey(a.title, a.album_artist)),
              ...(libHomeCache.added_items || []).filter((a) => !a.kind || a.kind === 'album').map((a) => normAlbumKey(a.title, a.artist || a.album_artist)),
            ].filter(Boolean);
            if (visible.includes('played')) {
              const pList = h.recently_played_items || (h.recently_played || []).filter((a) => a.id != null).map((a) => ({ kind: 'album', id: 'lib-' + a.id, album_id: a.id, title: a.title, artist: a.album_artist, year: a.year, image: `/v1/library/albums/${a.id}/cover` }));
              if (!pList.length) { const s = $('#h-played', main); if (s) s.remove(); homeCount('played', 0); }
              else drawMixedRow('played', pList);
            }
            if (visible.includes('added')) refreshAdded();
            const fe = $('#h-forgotten .hbody', main);
            if (fe) {
              const ts = h.forgotten || [];
              homeCount('forgotten', ts.length);
              if (!ts.length) { fe.parentElement.remove(); } else {
                const songs = ts.map((t, k) => ({ no: k + 1, title: t.title, artist: artists(t), album: t.album && t.album.title, album_id: t.album && t.album.id != null ? 'lib-' + t.album.id : null, duration_ms: t.duration_ms, track_id: t.id, id: trackPageId(t), image: t.album && t.album.id != null ? `/v1/library/albums/${t.album.id}/cover` : null }));
                fe.innerHTML = songRows(songs, { numbers: 'index' }); fe.parentElement.hidden = false; fe.parentElement.classList.add('fadein'); bindSongRows(fe, songs, {});
              }
            }
          }).catch((er) => {
            if (!here()) return;
            if (phoneMode() || (isListener() && er && er.status === 403)) { for (const k of ['played', 'added', 'forgotten']) { const s = $('#h-' + k, main); if (s) s.remove(); } return; }
            let said = false;
            for (const sect of $$('#h-played, #h-added, #h-forgotten', main)) {
              const el = $('.hbody', sect);
              if (!el || !el.querySelector('[aria-hidden="true"], .skeleton')) continue;
              if (said) { el.innerHTML = ''; sect.hidden = true; continue; }
              said = true; const k = sect.id.slice(2);
              el.innerHTML = '<p class="muted small hfail">The library did not answer. <button class="btn sm again" type="button" data-hretry>Try again</button></p>'; sect.hidden = false;
              retryOn(el, (k2) => { holdRow(el); loadLocal(k2 ? { ...k2, k } : null); });
            }
          }).finally(() => { if (resolveLocal) resolveLocal(); }).then(() => { if (kept && here()) focusRetry($(`#h-${kept.k || kept} .hbody`, main) || $('#h-played .hbody', main) || $('#h-setup:not(:empty)', main) || $('.page-head h2', main), kept); });
          if (localWant) rowChecks.push(loadLocal(null));

          // Yours on Pubky (only when signed in with Pubky AND non-empty, or failed)
          if (visible.includes('yours')) {
            if (state.pubkyUser || (state.me && (state.me.pubky || state.me.key))) {
              const loadYours = (kept) => loadHomeSection('yours').then((sc) => {
                const el = $('#h-yours .hbody', main); if (!el || !here()) return;
                if (sc.error) {
                  el.innerHTML = homeBody(sc, 'yours', false); el.parentElement.hidden = false; el.parentElement.classList.add('fadein');
                  retryOn(el, (k2) => { holdRow(el); loadYours(k2); });
                  focusRetry(el, kept);
                  homeCount('f:yours', 0); return;
                }
                if (!sc.partial && (!sc.items || !sc.items.length)) {
                  el.parentElement.remove(); homeCount('f:yours', 1);
                  focusRetry($('#h-played .hbody', main) || $('#h-setup:not(:empty)', main) || $('.page-head h2', main), kept);
                  return;
                }
                homeCount('f:yours', 0);
                el.innerHTML = homeBody(sc, 'yours', false); el.parentElement.hidden = false; el.parentElement.classList.add('fadein'); bindHome(el, sc);
                if (sc.partial) retryOn(el, (k2) => { holdRow(el); loadYours(k2); });
                focusRetry(el, kept);
                const see = $('#h-yours [data-seeall]', main); if (see) see.hidden = !(sc.items.length > 6);
                homeCount('h:yours', Math.round(el.offsetHeight)); if (see) homeCount('s:yours', see.hidden ? 0 : 1);
              });
              rowChecks.push(loadYours(null));
            } else {
              const ys = $('#h-yours', main); if (ys) ys.remove();
            }
          }

          // When nothing personal has appeared on Home yet, show Connect your music (unless setup card or a healthy streaming service is shown)
          Promise.allSettled([setupDrawn, sourcesDone, ...rowChecks]).then(() => {
            if (!here()) return;
            const n = $('#h-none', main); if (!n) return;
            const anyMine = ['listening', 'played', 'collections', 'added', 'svc-lists', 'svc-albums', 'forgotten', 'yours']
              .some((k) => { const el = document.getElementById('h-' + k); return el && !el.hidden && (el.innerHTML || '').trim().length > 0 && !(k === 'yours' && el.querySelector('.hfail') && !el.querySelector('.srow, .tile, .list-row')); });
            const hasSetup = !!$('#h-setup .card', main);
            const hasSrc = (phoneMode() ? offers('sources') : (can('own_play') || can('owner_music'))) && (state.sources || []).some((x) => !['archive', 'audius', 'jamendo', 'podcasts', 'radio', 'library'].includes(x.id) && srcHealthy(x) && !/^(previews|browser)/.test(String(x.status || '')));
            if (anyMine || hasSetup || hasSrc) { n.innerHTML = ''; n.className = ''; n.hidden = true; return; }
            n.className = 'section fadein';
            const srcBtns = (!phoneMode() || offers('sources')) ? '<button class="btn primary" type="button" data-connect-svc="tidal">TIDAL</button><button class="btn" type="button" data-connect-svc="qobuz">Qobuz</button>' : '';
            const noneLead = phoneMode()
              ? 'Sign in to a streaming service or add songs to start listening here.'
              : can('library_manage')
                ? 'Sign in to a streaming service or add a folder to start listening here.'
                : 'Sign in to a streaming service to start listening here.';
            n.innerHTML = `<div class="card setup-card connect-music-card"><div class="section-head"><h3>Connect your music</h3></div><p class="muted small">${noneLead}</p><div class="connect-music-btns">${srcBtns}${!phoneMode() && can('library_manage') ? '<button class="btn" type="button" id="setupadd">Add a folder</button>' : ''}</div></div>`;
            n.hidden = false;
            $$('[data-connect-svc]', n).forEach((b) => b.onclick = () => setView('settings', { tab: 'services', source: b.dataset.connectSvc }));
            const sa = $('#setupadd', n); if (sa) sa.onclick = () => settingsAt('library', 'folders');
          });
          break;
        }
        case 'home-section': {
          const { section, window, from } = state.viewArg || {};
          const backTo = from || (section === 'yours' ? 'home' : 'search');
          const backLabel = backTo === 'search' ? 'Discover' : 'Home';
          const apiBase = (backTo === 'search' || section !== 'yours') ? '/discover/explore' : '/home';
          main.innerHTML = backBtn(backTo, backLabel) + pageHead(HOME_TITLES[section] || 'Discover') + (section && section.startsWith('trending') ? `<div class="chips win">${WINDOWS.map(([w, l]) => `<button class="chip ${w === (window || '7d') ? 'on' : ''}" data-win="${w}">${l}</button>`).join('')}</div>` : '') + '<div id="hsfull"><div class="skeleton" style="height:400px"></div></div>';
          $('[data-back]', main).onclick = () => goBack(backTo);
          $$('[data-win]', main).forEach((b) => b.onclick = () => setView('home-section', { section, window: b.dataset.win, from: backTo }, 'replace'));
          // (an answer for a window since left, or a page since left, draws nothing)
          const shown = state.viewArg;
          const fill = async (place) => {
            let sc = await loadHomeSection(section, section && section.startsWith('trending') ? window || '7d' : null, 60, apiBase);
            if (['trending-songs', 'new', 'following'].includes(section)) {
              sc = { ...sc, items: (sc.items || []).filter((it) => !isKnownOrBookmarkedTrack(it)) };
            }
            const el = $('#hsfull'); if (state.view !== 'home-section' || state.viewArg !== shown || !el) return;
            saveCityDraft(el);
            el.innerHTML = homeBody(sc, section, true); el.classList.add('fadein'); bindHome(el, sc, true);
            retryOn(el, (k) => { const hold = k ? holdFocus(el) : null; holdRow(el); fill(hold); }, false);
            if (place) place('[data-hretry]');
          };
          await fill(null);
          break;
        }
        case 'tag': {
          // Pinakes matches all of a tag page's labels (match=all), and takes at most 3 that way
          const MATCH_ALL_MAX = 3;
          // (a label written twice in a link counts once)
          const labels = parseTagList(state.viewArg);
          const over = labels.length > MATCH_ALL_MAX;
          const [backView, backName] = homeFallback();
          if (!labels.length) {
            main.innerHTML = backBtn(backView, backName) + pageHead('Tags') + '<div id="tagbody">' + emptyState('tag', 'No tag chosen', 'Pick a tag from Your tags, Discover, or any song, album or collection.', offers('tags') ? { view: 'tags', label: 'Open Your tags' } : null) + '</div>';
            $('[data-back]', main).onclick = () => goBack(backView);
            break;
          }
          // The picked tags, whatever the answer is (loading, an error, nothing found): tap one for
          // only that tag, × takes it out (owner, 2026-11-12: "allow removing tags being looked for")
          const picked = labels.length > 1 ? `<div class="chips" id="tagpicked" role="group" aria-label="Tags looked for">${labels.map((l) => tagChip(l, { attrs: `data-tag-solo="${esc(l)}"`, title: `Only ${l}`, del: `data-tag-rm="${esc(l)}"` })).join('')}</div>` : '';
          main.innerHTML = backBtn(backView, backName) + pageHead(labels.map((l) => '#' + l).join(' + '), null, (over ? '' : `<button class="btn primary" id="tagplay" hidden>${icon('play')} Play songs</button><button class="btn" id="tagshuffle" aria-label="Shuffle" hidden>${icon('shuffle')}<span class="lbl"> Shuffle</span></button>`) + ((can('collections') || can('owner_music')) && labels.length && !over ? `<button class="btn" id="tagmkcol" aria-label="Make a collection">${icon('plus')} <span class="mk-long">Make a collection</span><span class="mk-short">Collection</span></button>` : '')) + picked + '<div id="tagcotags"></div><div id="tagbody">' + (over ? `<p class="muted small">A tag page matches up to ${MATCH_ALL_MAX} tags.</p>` : '<div class="skeleton" style="height:400px"></div>') + '</div>';
          $('[data-back]', main).onclick = () => goBack(backView);
          { const mk = $('#tagmkcol', main); if (mk) mk.onclick = () => { state.smartDraft = { name: labels.map((l) => '#' + l).join(' + '), reach: 'all', tags: [...labels], match: labels.length > 1 ? 'all' : 'any' }; setView('smart-edit', 'new'); }; }
          // Either redraws the page: the keyboard stays there, on the next × (the one before for the
          // last), or on the heading once one tag is left and the row is gone
          const redraw = (b, rest) => {
            const focused = document.activeElement === b; const i = labels.indexOf(b.dataset.tagRm); const arg = rest.join(',');
            let act = watchAct(focused);
            const drawn = setView('tag', arg, 'replace');
            // (setView aborts the old navCtl once the page begins, synchronously or after popPending: start a fresh watch then)
            if (focused) {
              if (popPending) popPending.then(() => { if (!act.acted()) act = watchAct(true); });
              else act = watchAct(true);
            }
            return drawn.then(() => {
              if (!focused || act.acted() || !lostFocus() || state.view !== 'tag' || state.viewArg !== arg) return;
              const next = rest.length > 1 && i >= 0 ? rest[Math.min(i, rest.length - 1)] : null;
              const to = (next != null && $$('[data-tag-rm]', main).find((x) => x.dataset.tagRm === next)) || $('.page-head h2', main);
              if (!to) return;
              if (to.tagName === 'H2') focusPage(to); else to.focus({ preventScroll: true });
            }).finally(() => act.stop());
          };
          $$('[data-tag-rm]', main).forEach((b) => b.onclick = () => redraw(b, labels.filter((l) => l !== b.dataset.tagRm)));
          $$('[data-tag-solo]', main).forEach((b) => b.onclick = () => redraw(b, [b.dataset.tagSolo]));
          // More labels than Pinakes takes (an old link): not asked; one can be removed above
          if (over) break;
          // A read that didn't answer has Try again, as Home's rows: it asks again in place (the
          // picked tags stay; an answer for a page since left or drawn again draws nothing)
          const el = $('#tagbody'); const cot = $('#tagcotags');
          const tagNav = navGen;
          const snapTagFocus = () => {
            const a = document.activeElement;
            if (!a || a === document.body || (!el.contains(a) && !cot.contains(a))) return null;
            if (cot.contains(a) && a.dataset.tagAdd != null) return { inCot: true, tagAdd: a.dataset.tagAdd };
            if (!el.contains(a)) return null;
            if (a.matches('[data-hretry]')) return { sel: '[data-hretry]' };
            if (a.matches('[data-home-signin]')) return { sel: '[data-home-signin]' };
            if (a.matches('[data-selstart]')) return { sel: '#hsongs [data-selstart]:not(.selone)' };
            if (a.matches('[data-hmore]')) return { sel: `[data-hmore="${CSS.escape(a.dataset.hmore)}"]` };
            const evBox = a.closest('[data-hevents]');
            const evRow = a.closest('[data-hopen]');
            if (evBox && evRow) return { hevents: evBox.dataset.hevents, hopen: evRow.dataset.hopen };
            const pRow = a.closest('.hperson-row[data-hperson]');
            if (pRow) {
              const pCtrl = a === pRow ? null : a.hasAttribute('data-hfollow') ? '[data-hfollow]' : a.dataset.tagOpen != null ? `[data-tag-open="${CSS.escape(a.dataset.tagOpen)}"]` : null;
              return { hperson: pRow.dataset.hperson, pCtrl };
            }
            const gridBox = a.closest('[data-hgrid]');
            const tile = a.closest('.tile[data-tile]');
            if (tile) return { hgrid: gridBox ? gridBox.dataset.hgrid : null, tileIdx: tile.dataset.tile, tilePlay: a.hasAttribute('data-tileplay') };
            const hcol = a.closest('[data-hcol]');
            if (hcol) return { hcol: hcol.dataset.hcol, hcolPlay: a.hasAttribute('data-hcolplay') };
            const row = a.closest('.srow[data-srow]');
            if (row) {
              const ctrlAttr = ['data-splay', 'data-smore', 'data-sfav', 'data-ssong', 'data-salbum', 'data-sver', 'data-cmore', 'data-calbum'].find((k) => a.hasAttribute(k));
              const ctrl = a.matches('.selbox input') ? '.selbox input'
                : ctrlAttr ? `[${ctrlAttr}]`
                  : a.dataset.artistCredit != null ? `[data-artist-credit="${CSS.escape(a.dataset.artistCredit)}"]`
                    : a.dataset.hperson != null ? `[data-hperson="${CSS.escape(a.dataset.hperson)}"]`
                      : null;
              return {
                tid: row.dataset.tid || null,
                suri: row.dataset.suri || null,
                rowIdx: row.dataset.srow ?? null,
                ctrl,
              };
            }
            return { sel: '[data-splay], [data-smore], [data-sfav], [data-tile], [data-hcol], [data-hperson], [data-hopen], [data-hretry]' };
          };
          const rowForSuri = (sc, suri) => {
            if (!suri) return null;
            const winMatch = (sc.items || []).find((x) => x && (
              x.uri === suri
              || x.page === suri
              || x.playable === suri
              || x.stream_uri === suri
              || (Array.isArray(x.entry_uris) && x.entry_uris.includes(suri))
              || (Array.isArray(x.sources) && x.sources.some((s) => s && (s.stream_uri === suri || s.url === suri)))
            ));
            const rowModel = winMatch ? asRow(winMatch) : null;
            if (rowModel && rowModel.track_id != null) {
              const byTid = $(`.srow[data-tid="${CSS.escape(String(rowModel.track_id))}"]`, el);
              if (byTid) return byTid;
            }
            const candUris = [suri, ...(rowModel ? [rowModel.uri, rowModel.page, rowModel.id] : []), ...(winMatch ? [
              winMatch.uri, winMatch.page, winMatch.playable, winMatch.stream_uri,
              ...(Array.isArray(winMatch.sources) ? winMatch.sources.map((s) => s && (s.stream_uri || s.url)) : []),
            ] : [])].filter(Boolean);
            for (const u of candUris) {
              const byUri = $(`.srow[data-suri="${CSS.escape(u)}"]`, el);
              if (byUri) return byUri;
            }
            if (winMatch && winMatch.in_library && winMatch.in_library.id != null) {
              return $(`.srow[data-tid="${CSS.escape(String(winMatch.in_library.id))}"]`, el);
            }
            return null;
          };
          const restoreTagFocus = (snap, sc) => {
            if (!snap || !lostFocus() || state.view !== 'tag' || navGen !== tagNav) return;
            const focusEl = (target) => {
              if (!target || target.disabled || target.closest('[hidden]') || !target.getClientRects().length || getComputedStyle(target).visibility === 'hidden') return false;
              if (target.matches(UNTAGGED)) keyable(target);
              if (!target.matches('button, a, input, [tabindex]')) return false;
              target.focus({ preventScroll: true });
              return document.activeElement === target;
            };
            const firstFocusable = (sel, scope) => $$(sel, scope).find(focusEl);
            const fallbackInBody = () => firstFocusable('.selbox input, [data-splay], [data-smore], [data-sfav], [data-tile], [data-hcol], [data-hperson], [data-hopen], [data-hretry]', el);
            if (snap.inCot) {
              if (focusEl($$('[data-tag-add]', cot).find((b) => b.dataset.tagAdd === snap.tagAdd)) || firstFocusable('[data-tag-add]', cot)) return;
              if (fallbackInBody()) return;
              const h = $('.page-head h2', main); if (h) focusPage(h);
              return;
            }
            if (snap.sel && focusEl($(snap.sel, el))) return;
            if (snap.hevents != null && snap.hopen != null && focusEl($(`[data-hevents="${CSS.escape(snap.hevents)}"] [data-hopen="${CSS.escape(snap.hopen)}"]`, el))) return;
            if (snap.hperson != null) {
              const pRow = $(`.hperson-row[data-hperson="${CSS.escape(snap.hperson)}"]`, el);
              if (pRow && (focusEl(snap.pCtrl && $(snap.pCtrl, pRow)) || focusEl(pRow))) return;
            }
            if (snap.tileIdx != null) {
              const scope = (snap.hgrid != null && $(`[data-hgrid="${CSS.escape(snap.hgrid)}"]`, el)) || el;
              const tile = $(`.tile[data-tile="${CSS.escape(snap.tileIdx)}"]`, scope);
              if (tile && (focusEl(snap.tilePlay && $('[data-tileplay]', tile)) || focusEl(tile))) return;
            }
            if (snap.hcol != null) {
              const hcol = $(`[data-hcol="${CSS.escape(snap.hcol)}"]`, el);
              if (hcol && (focusEl(snap.hcolPlay && $('[data-hcolplay]', hcol)) || focusEl(hcol))) return;
            }
            let matchedRow = snap.tid != null ? $(`.srow[data-tid="${CSS.escape(snap.tid)}"]`, el) : null;
            if (!matchedRow && snap.suri) matchedRow = rowForSuri(sc, snap.suri);
            if (!matchedRow && snap.rowIdx != null) {
              const rows = $$('.srow[data-srow]', el);
              if (rows.length) matchedRow = rows[Math.min(Number(snap.rowIdx), rows.length - 1)];
            }
            if (matchedRow) {
              const btn = snap.ctrl ? $(snap.ctrl, matchedRow) : null;
              if (focusEl(btn) || firstFocusable('.selbox input, [data-splay], [data-smore], [data-sfav], [data-ssong], [data-cmore], [data-tileplay]', matchedRow) || focusEl(matchedRow)) return;
            }
            if (fallbackInBody()) return;
            if (firstFocusable('[data-tag-add]', cot) || focusEl($('#tagmkcol', main))) return;
            const h = $('.page-head h2', main); if (h) focusPage(h);
          };
          // The page's songs from its head, as Bookmarks' Play songs and Shuffle: the ones that play here, in the page's
          // order; one that plays nowhere here is left out and said (playSongs). Shown once the answer has a song that plays
          // and its rows are drawn (homeBody draws none beside an error or a sign-in); off while Try again asks once more
          const tplay = $('#tagplay', main); const tshuf = $('#tagshuffle', main);
          const paintTagPlay = (sc) => {
            const rows = sc.error || sc.needs ? [] : homeParts(sc, true).songs.slice(0, 60).map(asRow);
            const n = rows.filter((t) => t.track_id != null || !!t.uri).length;
            const had = document.activeElement;
            tplay.hidden = !n; tshuf.hidden = n < 2; tplay.disabled = false; tshuf.disabled = false;
            tplay.onclick = (e) => playSongs(rows, 0, 'replace', null, e.currentTarget, undefined, { shuffle: false });
            tshuf.onclick = (e) => playSongs(rows, 0, 'replace', null, e.currentTarget, undefined, { shuffle: true });
            // (the one the keyboard was on went with a new answer: on Play songs, else on the heading)
            if ((had === tplay || had === tshuf) && had.hidden) { if (!tplay.hidden) tplay.focus({ preventScroll: true }); else { const h = $('.page-head h2', main); if (h) focusPage(h); } }
          };
          const paintTag = (sc, keepFocus = false) => {
            const snap = keepFocus ? snapTagFocus() : null;
            sc.items = sc.items || []; sc.tags = sc.tags || [];
            // Narrowing further only while another label fits (deduplicated after normalizing case/#)
            const seenCo = new Map();
            if (labels.length < MATCH_ALL_MAX) {
              for (const [l, c] of sc.tags) {
                const t = cleanTag(l);
                if (t && !labels.includes(t)) seenCo.set(t, Math.max(seenCo.get(t) || 0, c || 0));
              }
            }
            const co = [...seenCo.entries()].slice(0, 24);
            cot.innerHTML = co.length ? `<div class="chips" style="margin-bottom:14px"><span class="muted small">Also tagged:</span>${co.map(([l, c]) => tagChip(l, { count: c, attrs: `data-tag-add="${esc(l)}"`, title: `Narrow to ${labels.join(', ')} and ${l}` })).join('')}</div>` : '';
            $$('[data-tag-add]', cot).forEach((b) => b.onclick = () => setView('tag', [...labels, cleanTag(b.dataset.tagAdd)].join(',')));
            el.innerHTML = homeBody(sc, 'tag', true); el.classList.add('fadein'); bindHome(el, sc, true); paintTagPlay(sc);
            retryOn(el, (k) => { const hold = k ? holdFocus(el) : null; holdRow(el); tplay.disabled = true; tshuf.disabled = true; fill(hold); }, false);
            if (snap) restoreTagFocus(snap, sc);
          };
          // Each read of the page (the first, a Try again) has a number, taken when it is asked. Once one has drawn, a slower
          // answer asked before it (a poll for songs still being identified) is dropped, and that read's polls stop. Until
          // then the older one still draws: a Try again that never answers doesn't keep the page empty
          let tagRead = 0; let tagDrawn = 0;
          const pollTagPending = (attempt, read) => {
            const live = () => read === tagDrawn && state.view === 'tag' && navGen === tagNav && el.isConnected;
            if (attempt >= 8 || !live()) return;
            const timer = setTimeout(async () => {
              await waitListFree(live);
              if (!live()) return;
              const sc = await api('GET', `/home/tag?${new URLSearchParams({ labels: labels.join(','), limit: 60 })}`).catch(() => null);
              if (!sc || !live()) return;
              await waitListFree(live);
              if (!live()) return;
              const mr = main.getBoundingClientRect();
              const anchor = main.scrollTop > 0 ? $$('.srow', el).find((r) => r.getBoundingClientRect().bottom >= mr.top) : null;
              const anchorTid = anchor ? anchor.dataset.tid : null;
              const anchorUri = anchor ? anchor.dataset.suri : null;
              const beforeTop = anchor ? anchor.getBoundingClientRect().top : 0;
              paintTag(sc, true);
              if (anchorTid || anchorUri) {
                const matched = (anchorTid ? $(`.srow[data-tid="${CSS.escape(anchorTid)}"]`, el) : null) || rowForSuri(sc, anchorUri);
                if (matched) { const delta = matched.getBoundingClientRect().top - beforeTop; if (delta) main.scrollTop += delta; }
              }
              if (sc.identity_pending) pollTagPending(attempt + 1, read);
            }, attempt === 0 ? 150 : Math.min(800, 200 * attempt));
            if (navCtl) navCtl.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
          };
          const fill = async (place) => {
            const read = ++tagRead;
            const sc = await api('GET', `/home/tag?${new URLSearchParams({ labels: labels.join(','), limit: 60 })}`).catch((e) => ({ items: [], tags: [], error: e.message }));
            if (read < tagDrawn || state.view !== 'tag' || !el.isConnected) return;
            tagDrawn = read;
            paintTag(sc);
            if (place) place('[data-hretry]');
            if (sc.identity_pending) pollTagPending(0, read);
          };
          await fill(null);
          break;
        }
        case 'tags': {
          await renderYourTagsPage(api);
          break;
        }
        case 'favourites': {
          // (drawn again where it stands, a library change or a heart: no skeleton, the scroll and
          // the focus kept, keepPlace)
          const again = redrawing('favourites'); if (!again) loading();
          const libGen = state.libGen || 0;
          const f = await loadFavourites();
          if (state.view !== 'favourites') return;
          const none = !f.albums.length && !f.tracks.length && !f.artists.length && !f.other.length;
          // (an empty page says whether the owner's are kept on their homeserver: opened first, before
          // the node was asked whether it is signed in with Pubky, it asks, for 1.5 s at most)
          if (none && !isListener() && state.pubkyUser === undefined) {
            await Promise.race([pubkyUser(), new Promise((r) => setTimeout(r, 1500))]);
            if (state.view !== 'favourites') return;
          }
          // A listener's are on their own homeserver: connect it, approve it again, or what waits
          const hs = f.homeserver;
          const hsNote = !hs ? '' : !hs.connected ? `<div class="notice" id="hsnote"><p>Your bookmarks are kept on your own homeserver. Connect it once (one approval in Pubky Ring), then the bookmarks here are yours.</p><button class="btn primary" data-hsconnect>Connect your homeserver</button></div>`
            : hs.lost ? `<div class="notice warn" role="alert" id="hsnote"><p>Your homeserver no longer lets this node in. These are the node’s copy; approve it again to change them.</p><button class="btn" data-hsconnect>Approve again</button></div>`
              : hs.pending ? `<p class="muted small" id="hsnote" role="status">${countOf(hs.pending, 'changes')} wait on this node until your homeserver answers.</p>`
                : hs.stale ? '<p class="muted small" id="hsnote" role="status">Your homeserver didn’t answer just now: this is the node’s copy.</p>' : '';
          // The count names only the kinds there are, in the order of the sections below (none on an
          // empty page: its empty state says so), with the other services' ones too
          const favCount = [[f.albums, 'albums'], [f.artists, 'artists'], [f.tracks, 'songs']].filter(([l]) => l.length).map(([l, w]) => countOf(l.length, w))
            .concat(f.other.length ? [`${fmtCount(f.other.length)} from other services`] : []).join(' · ') || null;
          const favTotal = f.albums.length + f.artists.length + f.tracks.length + f.other.length;
          const oldFilter = again ? $('#filter', main) : null;
          const oldNone = again ? ($('.filter-none', main)?.textContent || '') : '';
          const hadFocus = again && main.contains(document.activeElement);
          const place = again ? keepPlace() : null;
          // (drawn again: the other services' rows stay as they are until their new ones come)
          const oldOther = again ? $('#favother', main) : null; const favMine = state.favDraw = (state.favDraw || 0) + 1;
          let retryNow = null; let pendingFavOther = null;
          const retryAfterPending = f.other.length > 0 && !(offers('discover') && f.other.length <= 50);
          // (Play songs and Shuffle, as an album's or a collection's Play and Shuffle; Shuffle from two songs)
          const favTracks = (f.tracks || []).map((t) => (f.groups && t && t.id != null && Array.isArray(f.groups['track:' + t.id])
            ? { ...t, entry_uris: f.groups['track:' + t.id] }
            : t));
          // A page of one kind only (only songs, the usual case) has no heading over it, as a tag page: the count
          // under the title already names it ("1 song"). The songs keep an empty head while Select goes in it:
          // two songs or more, or one left of those being selected from (its tick and the bar go on)
          const lone = [f.albums, f.artists, favTracks, f.other].filter((l) => l.length).length === 1;
          const favHead = (name, sel) => (!lone ? `<div class="section-head"><h3>${name}</h3></div>` : sel ? '<div class="section-head"></div>' : '');
          main.innerHTML = pageHead('Bookmarks', favCount, (favTotal > 12 ? filterBox('Filter bookmarks') : '') + (favTracks.length ? `<button class="btn primary" id="favplay">${icon('play')} Play songs</button>` : '') + (favTracks.length > 1 ? `<button class="btn" id="favshuffle">${icon('shuffle')} Shuffle</button>` : ''))
            + hsNote
            + (none && !(hs && !hs.connected) ? emptyState('bookmark', 'No bookmarks yet', favHowTo(hs), favWayOn(), true) : '')
            + (f.albums.length ? `<section class="section" id="favalbums">${favHead('Albums')}${albumGrid(f.albums)}</section>` : '')
            + (f.artists.length ? `<section class="section" id="favartists">${favHead('Artists')}<div class="list">${f.artists.map(artistRow).join('')}</div></section>` : '')
            + (favTracks.length ? `<section class="section" id="favsongs">${favHead('Songs', favTracks.length > 1 || (!selRemoving && !!selOn() && selOn().where === 'favsongs'))}${trackRows(favTracks, { key: 'fav', libGen })}</section>` : '')
            + (f.other.length ? `<section class="section" id="favothersec">${favHead('From other services')}<div id="favother"><div class="skeleton" style="height:56px"></div></div></section>` : '');
          lists.fav = favTracks; bindTrackRows(main, lists); // (its rows work while the rest is still coming)
          { const ar = $('#favartists', main); if (ar) bindArtistRows(ar); }
          if (oldOther) {
            const nb = $('#favother', main);
            if (nb) nb.replaceWith(oldOther);
            // Keep a kept Try again button wired to the new draw's refresh/retry while oldOther is on screen.
            const oldRetry = $('[data-favretry]', oldOther);
            if (oldRetry) {
              oldRetry.onclick = async () => {
                if (state.view !== 'favourites' || state.favDraw !== favMine) return;
                if (pendingFavOther) await pendingFavOther.catch(() => {});
                if ((oldRetry.isConnected || retryAfterPending) && state.view === 'favourites' && state.favDraw === favMine && retryNow) return retryNow();
              };
            }
          }
          const hc = $('[data-hsconnect]', main); if (hc) hc.onclick = async () => { if (await homeserverDialog(!!(hs && hs.lost))) render(); };
          const fp = $('#favplay'); const fsh = $('#favshuffle');
          const fEl = $('#filter', main);
          if (fEl && oldFilter && oldFilter.value) fEl.value = oldFilter.value;
          const albumEls = $$('#favalbums .tile[data-album]', main).map((el, k) => [el, `${f.albums[k]?.title || ''} ${f.albums[k]?.album_artist || ''} ${f.albums[k]?.year || ''}`.toLowerCase()]);
          const artistEls = $$('#favartists [data-artist]', main).map((el, k) => [el, String(f.artists[k]?.name || '').toLowerCase()]);
          const songEls = $$('#favsongs .track[data-i]', main).map((el, k) => { const t = f.tracks[k]; return [el, `${t?.title || ''} ${(t?.artists || []).map((a) => a.name).join(' ')} ${(t?.album && t.album.title) || ''}`.toLowerCase()]; });
          const favOther = $('#favother', main); // (none now: the last one was taken out since the draw before)
          let otherEls = oldOther && favOther ? $$('[data-ditem]', favOther).map((el) => [el, `${el.textContent} ${el.dataset.uri || ''}`.toLowerCase()]) : [];
          // (those rows kept from before the filter went, at a dozen or fewer: all of them show)
          if (!fEl) otherEls.forEach(([el]) => { el.classList.remove('filtered'); el.hidden = false; });
          let otherRead = !f.other.length || otherEls.length > 0; // (until they are read, "N shown…" and no "No bookmark matches")
          const favNone = fEl ? filterNone($('#favothersec, #favsongs, #favartists, #favalbums', main) ? main.lastElementChild : null, 'bookmark', oldNone) : null;
          const applyFilter = () => {
            if (!fEl) return;
            const q = fEl.value.trim(); const lq = q.toLowerCase();
            let nAlbums = 0; for (const [el, text] of albumEls) { el.hidden = !text.includes(lq); if (!el.hidden) nAlbums++; }
            let nArtists = 0; for (const [el, text] of artistEls) { el.hidden = !text.includes(lq); if (!el.hidden) nArtists++; }
            let nSongs = 0; for (const [el, text] of songEls) { const hide = !text.includes(lq); el.classList.toggle('filtered', hide); el.hidden = hide; if (!hide) nSongs++; }
            let nOther = 0; for (const [el, text] of otherEls) { const hide = !text.includes(lq); el.classList.toggle('filtered', hide); el.hidden = hide; if (!hide) nOther++; }
            const aSec = $('#favalbums', main); if (aSec) aSec.hidden = !!(q && !nAlbums);
            const arSec = $('#favartists', main); if (arSec) arSec.hidden = !!(q && !nArtists);
            const sSec = $('#favsongs', main); if (sSec) { sSec.hidden = !!(q && !nSongs); sSec.dispatchEvent(new CustomEvent('sel-filter')); }
            const oSec = $('#favothersec', main); if (oSec) oSec.hidden = !!(q && otherRead && !nOther);
            if (fp) fp.disabled = !!(q && !nSongs);
            if (fsh) fsh.disabled = !!(q && nSongs < 2);
            const shownTotal = nAlbums + nArtists + nSongs + nOther;
            const c = $('.page-head .count', main); if (c) c.dataset.filtered = !q ? '' : otherRead ? `${fmtCount(shownTotal)} shown` : shownTotal ? `${fmtCount(shownTotal)} shown…` : '';
            favNone(q, shownTotal || (otherRead ? 0 : 1));
          };
          if (fEl) {
            fEl.oninput = applyFilter;
            // (Escape empties the filter; the next one ends Select, not both at once)
            clearOnEsc(fEl, applyFilter, true);
            if (fEl.value.trim()) applyFilter();
          }
          const focusFavFallback = (extra = []) => {
            const pick = [...extra, '#favsongs [data-selstart]:not(.selone)', '#favsongs [data-act="more"]', '#favother [data-dmore]', '#favartists [data-artist]', '#favalbums [data-album]', '.empty > .btn', '[data-hsconnect]']
              .map((q) => $$(q, main).find((el) => el.getClientRects().length > 0 && !el.closest('[hidden]') && getComputedStyle(el).visibility !== 'hidden'))
              .find(Boolean);
            // (a row drawn in this same step isn't in the Tab order yet: it is made so first, as keepPlace does)
            if (pick) { if (pick.matches(UNTAGGED)) keyable(pick); pick.focus({ preventScroll: true }); return; }
            const h = $('.page-head h2', main); if (h) focusPage(h);
          };
          if (favTracks.length) {
            enableSelect($('#favsongs', main), trackSelectItems(favTracks), {
              remove: async (idx) => {
                let n = 0;
                const undone = [];
                let firstErr = null;
                try {
                  for (const k of idx) {
                    const t = favTracks[k]; if (!t) continue;
                    const meta = trackFavMeta(t);
                    let refs = trackFavRefs(t);
                    if (refs) {
                      if (!(await removeFavourites(refs, true, true, meta))) break;
                    } else {
                      const ref = t.id != null ? { track_id: t.id } : (t.page ? { uri: t.page } : null);
                      if (!ref) continue;
                      refs = [ref];
                      if (!(await setFavourite(ref, false, true, true, meta))) break;
                    }
                    undone.push({ refs, meta, name: t.title, tid: t.id });
                    n++;
                  }
                } catch (e) {
                  firstErr = e;
                } finally {
                  if (n) {
                    await loadFavourites().catch(() => {});
                    if (state.view === 'favourites') await render();
                    if (firstErr) {
                      bookmarkUndoToast(undone, `Removed ${countOf(n, 'songs')} from Bookmarks; ${firstErr.message || 'couldn’t remove the rest'}`, { kind: 'error', noun: 'songs', fromView: 'favourites', deferFocus: true });
                    } else {
                      bookmarkUndoToast(undone, `Removed ${countOf(n, 'songs')} from Bookmarks`, { noun: 'songs', fromView: 'favourites', deferFocus: true });
                    }
                  } else if (firstErr) {
                    throw firstErr;
                  }
                }
              },
              afterRemove: () => focusFavFallback(),
            });
          }
          const shownTracks = () => (!fEl || !fEl.value.trim() ? f.tracks : f.tracks.filter((_, k) => !songEls[k]?.[0]?.classList.contains('filtered')));
          if (fp) fp.onclick = () => playTracks(shownTracks(), true, 'end', { shuffle: false });
          if (fsh) fsh.onclick = () => playTracks(shownTracks(), true, 'end', { shuffle: true });
          state.drawnPage = 'favourites';
          if (place) {
            place();
            if (oldFilter && fEl && fEl.value && document.activeElement === fEl) { try { fEl.setSelectionRange(oldFilter.selectionStart, oldFilter.selectionEnd, oldFilter.selectionDirection || 'none'); } catch { /* no caret */ } }
          }
          if (hadFocus && lostFocus() && !menuFocusHold) focusFavFallback();
          // (an older draw's answer that comes after a newer draw's is not put in)
          // (the keyboard on one of those rows stays on it when the new ones come)
          // (not waited for: it can take long, and Remove holds the list and the selection's bar until the page is
          // drawn. Back waits for it before it scrolls to where the page was, 14-routing.js)
          if (state.favOnline) { window.removeEventListener('online', state.favOnline); state.favOnline = null; }
          state.favOther = null;
          state.favOtherItems = null;
          if (f.other.length) {
            const favFilterText = (it) => `${itemName(it)} ${it.artist || ''} ${(it.site && siteName(it.site)) || ''} ${it.uri || ''}`.toLowerCase();
            const favSvcKey = (it) => (it && (serviceOfUrl(it.uri || it.page || '') || (it.site || '').toLowerCase())) || 'service';
            const favFailHtml = (arr) => {
              const n = arr.filter((it) => it && !it.title && it.error && !it.gone).length;
              if (!n) return '';
              const label = n === 1 ? (arr.length === 1 ? 'this name' : '1 name') : `${fmtCount(n)} names`;
              return `<div class="notice warn retry" role="status" data-favfail>Couldn\u2019t load ${label}. <button class="btn sm" type="button" data-favretry>Try again</button></div>`;
            };
            const aliveFav = () => { const bx = $('#favother'); return bx && state.view === 'favourites' && state.favDraw === favMine ? bx : null; };
            let items = [];
            let runGen = 0;
            const pausedSvc = new Set();
            const syncFavCount = () => {
              const c = $('.page-head .count', main);
              if (!c) return;
              const txt = [[f.albums, 'albums'], [f.artists, 'artists'], [f.tracks, 'songs']].filter(([l]) => l.length).map(([l, w]) => countOf(l.length, w))
                .concat(items.length ? [`${fmtCount(items.length)} from other services`] : []).join(' · ') || '';
              if (txt) c.innerHTML = countPartsHtml(txt);
            };
            const attachGroups = (it) => {
              if (!it) return it;
              const grp = f.groups && it.uri && Array.isArray(f.groups[it.uri]) ? f.groups[it.uri] : null;
              if (!grp || !grp.length) return it;
              const merged = [...new Set([...(Array.isArray(it.entry_uris) ? it.entry_uris : []), ...grp])];
              return { ...it, entry_uris: merged };
            };
            // Coalesce rows that share exact identity entry_uris (non-chaining; winner source leads).
            const coalesceFavItems = (list) => {
              const out = [];
              const mergedIdx = new Set();
              const keyOf = (it) => (it && (it.uri || it.page)) || '';
              const sameExactGroup = (a, b) => {
                const ea = Array.isArray(a && a.entry_uris) && a.entry_uris.length > 1 ? a.entry_uris : null;
                if (!ea) return false;
                const ka = keyOf(a); const kb = keyOf(b);
                if (!kb || !ea.includes(kb)) return false;
                const eb = Array.isArray(b && b.entry_uris) && b.entry_uris.length > 1 ? b.entry_uris : null;
                return !eb || (ka && eb.includes(ka));
              };
              const winScore = (it) => {
                const wUrl = it && Array.isArray(it.sources) && it.sources.length ? ((it.sources.find((s) => s && s.chosen) || it.sources[0]) || {}).url : null;
                return (wUrl && keyOf(it) === wUrl ? 2 : 0) + (it && it.title ? 1 : 0);
              };
              for (let i = 0; i < list.length; i++) {
                if (mergedIdx.has(i)) continue;
                const grp = [list[i]];
                mergedIdx.add(i);
                for (let j = i + 1; j < list.length; j++) {
                  if (mergedIdx.has(j)) continue;
                  if (sameExactGroup(list[i], list[j]) || sameExactGroup(list[j], list[i])) {
                    grp.push(list[j]);
                    mergedIdx.add(j);
                  }
                }
                if (grp.length === 1) { out.push(attachGroups(grp[0])); continue; }
                let winner = grp[0];
                for (let g = 1; g < grp.length; g++) {
                  if (winScore(grp[g]) > winScore(winner)) winner = grp[g];
                }
                const allUris = [...new Set(grp.flatMap((x) => [keyOf(x), ...(Array.isArray(x.entry_uris) ? x.entry_uris : [])]).filter(Boolean))];
                const sources = winner.sources && winner.sources.length ? winner.sources : (grp.find((x) => Array.isArray(x.sources) && x.sources.length)?.sources || []);
                out.push(attachGroups({ ...winner, entry_uris: allUris, sources }));
              }
              return out;
            };

            const syncBannerAndOnline = (box) => {
              const fb = $('#favfailbox', box);
              if (fb) {
                const hadRetry = fb.contains(document.activeElement);
                const prevH = fb.offsetHeight;
                fb.innerHTML = favFailHtml(items);
                const delta = fb.offsetHeight - prevH;
                if (delta && main.scrollTop > 0) main.scrollTop += delta;
                const rb = $('[data-favretry]', fb);
                if (rb) rb.onclick = () => retryFailed();
                if (hadRetry && lostFocus()) {
                  if (rb) rb.focus({ preventScroll: true });
                  else focusFavFallback(['#favother [data-dmore]', '#favother [data-dplay]']);
                }
              }
              const hasFail = items.some((it) => it && !it.title && it.error && !it.gone);
              if (hasFail && !state.favOnline) {
                const fn = () => {
                  window.removeEventListener('online', fn);
                  if (state.favOnline === fn) state.favOnline = null;
                  if (aliveFav()) retryFailed();
                };
                state.favOnline = fn;
                window.addEventListener('online', fn);
              } else if (!hasFail && state.favOnline) {
                window.removeEventListener('online', state.favOnline);
                state.favOnline = null;
              }
            };

            const patchRows = (box, indices) => {
              if (!indices.length) return;
              const act = document.activeElement;
              const fRow = act && box.contains(act) ? act.closest('[data-ditem]') : null;
              const fIdx = fRow ? Number(fRow.dataset.ditem) : null;
              const fSel = act && fRow ? (act.hasAttribute('data-dplay') ? '[data-dplay]' : act.hasAttribute('data-dmore') ? '[data-dmore]' : null) : null;
              const scrollAnchor = main.scrollTop > 0 ? otherEls.find(([el]) => el && !el.hidden && el.getBoundingClientRect().bottom >= main.getBoundingClientRect().top) : null;
              const anchorBefore = scrollAnchor ? scrollAnchor[0].getBoundingClientRect().top : 0;
              const tmp = document.createElement('div');
              for (const idx of indices) {
                const oldEl = otherEls[idx] && otherEls[idx][0];
                if (!oldEl) continue;
                tmp.innerHTML = discoverRowHtml(items[idx], idx);
                const nextEl = tmp.firstElementChild;
                if (fIdx === idx) {
                  // Replace inner contents & attributes on the focused row so keyboard focus does not drop during progressive updates.
                  oldEl.className = nextEl.className;
                  oldEl.innerHTML = nextEl.innerHTML;
                  if (fSel) {
                    const btn = $(fSel, oldEl) || $('[data-dmore], [data-dplay]', oldEl);
                    if (btn) btn.focus({ preventScroll: true });
                    else focusFavFallback(['#favother [data-dmore]', '#favother [data-dplay]', '#favother [data-favretry]']);
                  } else if (document.activeElement !== oldEl) oldEl.focus({ preventScroll: true });
                  otherEls[idx] = [oldEl, favFilterText(items[idx])];
                } else {
                  oldEl.replaceWith(nextEl);
                  otherEls[idx] = [nextEl, favFilterText(items[idx])];
                }
              }
              otherRead = true;
              applyFilter();
              if (scrollAnchor && scrollAnchor[0] && scrollAnchor[0].isConnected) {
                const delta = scrollAnchor[0].getBoundingClientRect().top - anchorBefore;
                if (delta) main.scrollTop += delta;
              }
            };

            const pickVisibleBatch = (todo, n = 16) => {
              if (todo.length <= n) return todo.slice();
              const mr = main.getBoundingClientRect();
              const vh = mr.height || window.innerHeight || 800;
              const top = mr.top - 120;
              const bot = mr.bottom + vh;
              const filtered = !!(fEl && fEl.value.trim());
              const vis = [];
              if (!filtered) {
                let lo = 0; let hi = todo.length - 1;
                while (lo < hi) {
                  const mid = (lo + hi) >> 1;
                  const el = otherEls[todo[mid]] && otherEls[todo[mid]][0];
                  if (el && el.getBoundingClientRect().bottom < top) lo = mid + 1;
                  else hi = mid;
                }
                for (let k = lo; k < todo.length && vis.length < n; k++) {
                  const el = otherEls[todo[k]] && otherEls[todo[k]][0];
                  if (el && el.getBoundingClientRect().top > bot) break;
                  vis.push(todo[k]);
                }
                if (vis.length >= n) return vis;
                const taken = new Set(vis);
                for (let k = lo; k < todo.length && vis.length < n; k++) {
                  if (!taken.has(todo[k])) { vis.push(todo[k]); taken.add(todo[k]); }
                }
                for (let k = 0; k < todo.length && vis.length < n; k++) {
                  if (!taken.has(todo[k])) vis.push(todo[k]);
                }
                return vis;
              }
              const taken = new Set();
              for (const idx of todo) {
                const el = otherEls[idx] && otherEls[idx][0];
                if (!el || el.hidden) continue;
                const r = el.getBoundingClientRect();
                if (r.bottom >= top && r.top <= bot) { vis.push(idx); taken.add(idx); if (vis.length >= n) return vis; }
              }
              for (const idx of todo) {
                if (!taken.has(idx)) { vis.push(idx); if (vis.length >= n) break; }
              }
              return vis;
            };

            const redrawCoalesced = (box, nextItems) => {
              const mr = main.getBoundingClientRect();
              const anchor = main.scrollTop > 0 ? otherEls.find(([el]) => el && !el.hidden && el.getBoundingClientRect().bottom >= mr.top) : null;
              const anchorKey = anchor && anchor[0] ? anchor[0].dataset.uri : null;
              const anchorBefore = anchor && anchor[0] ? anchor[0].getBoundingClientRect().top : 0;
              const act = document.activeElement;
              const fRow = act && box.contains(act) ? act.closest('[data-ditem]') : null;
              const fUri = fRow ? fRow.dataset.uri : null;
              const fSel = act && fRow ? (act.hasAttribute('data-dplay') ? '[data-dplay]' : act.hasAttribute('data-dmore') ? '[data-dmore]' : null) : null;
              items = nextItems;
              state.favOtherItems = items;
              box.innerHTML = `<div id="favfailbox"></div>${discoverRows(items)}`;
              bindDiscoverRows(items, box);
              otherEls = items.map((it, i) => [$(`[data-ditem="${i}"]`, box), favFilterText(it)]);
              otherRead = true;
              syncFavCount();
              applyFilter();
              syncBannerAndOnline(box);
              if (fUri) {
                const match = items.findIndex((it) => it && (it.uri === fUri || (Array.isArray(it.entry_uris) && it.entry_uris.includes(fUri))));
                const r = match >= 0 ? $(`[data-ditem="${match}"]`, box) : null;
                const to = r && fSel ? $(fSel, r) : r;
                if (to) to.focus({ preventScroll: true });
              }
              if (anchorKey) {
                const aIdx = items.findIndex((it) => it && (it.uri === anchorKey || (Array.isArray(it.entry_uris) && it.entry_uris.includes(anchorKey))));
                const aEl = aIdx >= 0 ? otherEls[aIdx]?.[0] : null;
                if (aEl && aEl.isConnected) {
                  const delta = aEl.getBoundingClientRect().top - anchorBefore;
                  if (delta) main.scrollTop += delta;
                }
              }
            };
            const applyBatchUpdates = async (touchedIndices) => {
              await waitListFree(() => !!aliveFav(), { allowMenu: true });
              const box = aliveFav();
              if (!box) return false;
              const nextItems = coalesceFavItems(items);
              if (nextItems.length < items.length) {
                redrawCoalesced(box, nextItems);
              } else {
                patchRows(box, touchedIndices);
                syncBannerAndOnline(box);
              }
              return true;
            };
            const runBatchLoop = async () => {
              const myRun = ++runGen;
              const svcStreak = new Map(); // service -> consecutive error count + first reason across batches
              for (;;) {
                const box = aliveFav();
                if (!box || runGen !== myRun) return;
                const todo = [];
                for (let i = 0; i < items.length; i++) {
                  const it = items[i];
                  if (it && !it.title && !it.gone && it.loading && !pausedSvc.has(favSvcKey(it))) todo.push(i);
                }
                if (!todo.length) { syncBannerAndOnline(box); return; }
                const batchIdx = pickVisibleBatch(todo, 16);
                const fresh = await describe(batchIdx.map((i) => items[i].uri));
                const bx2 = aliveFav();
                if (!bx2 || runGen !== myRun) return;
                const touched = [...batchIdx];
                const newPaused = new Map(); // service -> why its other names are not asked for
                let hardStop = null;
                for (let k = 0; k < batchIdx.length; k++) {
                  const idx = batchIdx[k];
                  const res = attachGroups(fresh[k] || { ...items[idx], error: 'Name couldn\u2019t be loaded' });
                  items[idx] = { ...res, loading: false };
                  if (res.stop) hardStop = res.error || 'Name couldn\u2019t be loaded';
                  const svc = favSvcKey(res);
                  if (res.rate_limited && !pausedSvc.has(svc)) {
                    pausedSvc.add(svc);
                    newPaused.set(svc, res.error || 'Too many requests \u2014 try again in a moment');
                  } else if (res.title || res.gone) {
                    svcStreak.delete(svc);
                  } else if (res.error) {
                    const st = svcStreak.get(svc) || { n: 0, why: '' };
                    st.n++; st.why = st.why || res.error;
                    svcStreak.set(svc, st);
                  }
                }
                // (signed out, or the service can't be reached: every one of its rows failed, so the next batches
                // would too. From four consecutive rows on, across batches, so one broken link never stops the others)
                for (const [svc, st] of svcStreak) if (st.n >= 4 && !pausedSvc.has(svc)) { pausedSvc.add(svc); newPaused.set(svc, st.why); }
                if (hardStop) {
                  for (let j = 0; j < items.length; j++) {
                    const it = items[j];
                    if (it && !it.title && !it.gone && it.loading) {
                      items[j] = { ...it, loading: false, error: hardStop };
                      touched.push(j);
                    }
                  }
                  await applyBatchUpdates(touched);
                  return;
                }
                if (newPaused.size) {
                  for (let j = 0; j < items.length; j++) {
                    const it = items[j];
                    if (it && !it.title && !it.gone && it.loading && newPaused.has(favSvcKey(it))) {
                      items[j] = { ...it, loading: false, error: newPaused.get(favSvcKey(it)) };
                      touched.push(j);
                    }
                  }
                }
                if (!(await applyBatchUpdates(touched)) || runGen !== myRun) return;
              }
            };

            const retryFailed = async () => {
              const box = aliveFav();
              if (!box) return;
              const hadRetryFocus = !!(document.activeElement && box.contains(document.activeElement) && document.activeElement.hasAttribute('data-favretry'));
              const act = watchAct(hadRetryFocus);
              pausedSvc.clear();
              const failedIdx = [];
              for (let i = 0; i < items.length; i++) {
                const it = items[i];
                if (it && !it.title && !it.gone && it.error) {
                  items[i] = { ...it, loading: true, error: null };
                  failedIdx.push(i);
                }
              }
              if (!failedIdx.length) { act.stop(); return; }
              try {
                patchRows(box, failedIdx);
                syncBannerAndOnline(box);
                if (offers('discover') && f.other.length <= 50) {
                  const fresh = await describe(failedIdx.map((i) => items[i].uri));
                  if (!aliveFav()) return;
                  for (let k = 0; k < failedIdx.length; k++) {
                    const idx = failedIdx[k];
                    items[idx] = { ...attachGroups(fresh[k] || { ...items[idx], error: 'Name couldn\u2019t be loaded' }), loading: false };
                  }
                  if (!(await applyBatchUpdates(failedIdx))) return;
                } else {
                  await runBatchLoop();
                }
                const bx = aliveFav();
                if (hadRetryFocus && !act.acted() && bx) {
                  const rb = $('[data-favretry]', bx);
                  if (rb && (lostFocus() || bx.contains(document.activeElement))) rb.focus({ preventScroll: true });
                  else if (lostFocus()) focusFavFallback(['#favother [data-dmore]', '#favother [data-dplay]']);
                }
              } finally {
                act.stop();
              }
            };

            retryNow = retryFailed;

            if (offers('discover') && f.other.length <= 50) {
              pendingFavOther = state.favOther = describe(f.other).then(async (got) => {
                await waitListFree(() => !!aliveFav(), { allowMenu: true });
                const box = aliveFav(); if (!box) return;
                items = coalesceFavItems(got.map(attachGroups));
                state.favOtherItems = items;
                const hadBox = box.contains(document.activeElement);
                const hadRetry = hadBox && !!document.activeElement?.hasAttribute('data-favretry');
                const back = hadBox ? keepPlace() : null;
                box.innerHTML = `<div id="favfailbox"></div>${discoverRows(items)}`;
                bindDiscoverRows(items, box);
                otherEls = items.map((it, i) => [$(`[data-ditem="${i}"]`, box), favFilterText(it)]);
                otherRead = true;
                syncFavCount();
                applyFilter();
                syncBannerAndOnline(box);
                if (back) back();
                if (hadBox && lostFocus()) focusFavFallback(hadRetry ? ['#favother [data-favretry]', '#favother [data-dmore]', '#favother [data-dplay]'] : ['#favother [data-dmore]', '#favother [data-dplay]', '#favother [data-favretry]']);
              });
            } else {
              const cachedChunks = [];
              for (let i = 0; i < f.other.length; i += 500) {
                cachedChunks.push(describe(f.other.slice(i, i + 500), { cachedOnly: true }));
              }
              pendingFavOther = state.favOther = Promise.all(cachedChunks).then(async (parts) => {
                await waitListFree(() => !!aliveFav(), { allowMenu: true });
                const box = aliveFav(); if (!box) return;
                items = coalesceFavItems(parts.flat().map((it) => attachGroups(it && !it.title && !it.gone && !it.error ? { ...it, loading: true } : it)));
                state.favOtherItems = items;
                const hadBox = box.contains(document.activeElement);
                const hadRetry = hadBox && !!document.activeElement?.hasAttribute('data-favretry');
                const back = hadBox ? keepPlace() : null;
                box.innerHTML = `<div id="favfailbox"></div>${discoverRows(items)}`;
                bindDiscoverRows(items, box);
                otherEls = items.map((it, i) => [$(`[data-ditem="${i}"]`, box), favFilterText(it)]);
                otherRead = true;
                syncFavCount();
                applyFilter();
                syncBannerAndOnline(box);
                if (back) back();
                if (hadBox && lostFocus()) focusFavFallback(hadRetry ? ['#favother [data-favretry]', '#favother [data-dmore]', '#favother [data-dplay]'] : ['#favother [data-dmore]', '#favother [data-dplay]', '#favother [data-favretry]']);
                runBatchLoop();
              });
            }
          }
          if (f.identity_pending) {
            const favNav = navGen;
            const timer = setTimeout(async () => {
              await waitListFree(() => state.view === 'favourites' && navGen === favNav && state.favDraw === favMine);
              if (state.view !== 'favourites' || navGen !== favNav || state.favDraw !== favMine) return;
              await loadFavourites().catch(() => {});
              await waitListFree(() => state.view === 'favourites' && navGen === favNav && state.favDraw === favMine);
              if (state.view === 'favourites' && navGen !== favNav && state.favDraw !== favMine) return;
              if (state.view === 'favourites' && navGen === favNav && state.favDraw === favMine) render();
            }, 350);
            if (navCtl) navCtl.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
          }
          break;
        }
        case 'albums': {
          const mine = listMine = ++pageGen.albums;
          const again = redrawing('albums'); if (!again) loading();
          const albums = await albumsAll();
          if (listStale('albums', mine)) return;
          // No albums but songs: their files have no album tags (Settings' folders wouldn't help)
          const songs = albums.length ? 0 : await api('GET', '/library/stats').then((st) => st.tracks || 0, () => 0);
          if (listStale('albums', mine)) return;
          const lp = listPref('albums');
          // Favourites on a cold start: the list waits for the favourites (not "No favourite albums"),
          // 3 s at most (a listener's first go to their homeserver can take longer), then is drawn
          // again once they are in
          let favLate = false; let favFailed = null;
          if (lp.fav && favLoad) {
            const fl = favLoad;
            // (once is enough: drawn again meanwhile, by a sort or a chip, it doesn't wait again)
            if (favRedraw !== fl) await Promise.race([fl.catch(() => {}), new Promise((ok) => setTimeout(ok, 3000))]);
            if (listStale('albums', mine)) return;
            favLate = !fl.done; favFailed = fl.error || null;
            // Drawn again when they are in, while it still shows Favourites (those listed already
            // can be joined by new ones; drawn where it stands, keepList)
            if (favLate && favRedraw !== fl) { favRedraw = fl; const again = () => { if (state.view === 'albums' && listPref('albums').fav) render(); }; fl.then(again, again); }
          }
          pageShown.albums = mine;
          const sorted = sortList('albums', albums.filter((a) => inFocus(a, state.focus) && (!lp.fav || albumFav(a))), lp.sort || 'name');
          const shown = sorted; const kept = keepList('albums', again, '#albumgrid .tile');
          const letters = (lp.sort || 'name') === 'name' && shown.length > 40 ? [...new Set(shown.map((a) => firstLetter(a.title)))] : (lp.sort === 'artist' && shown.length > 40 ? [...new Set(shown.map((a) => firstLetter(a.album_artist)))] : []);
          // While the favourites are still coming the page says so, without a count ("0 of 45" would
          // say none are hearted, "45" that all of them are)
          const waiting = favLate && !shown.length;
          // They couldn't be read (the node or a listener's homeserver didn't answer): it says so, with
          // Try again and no count ("0 of 45" and "No favourite albums" said none were hearted)
          const failed = !!favFailed && !shown.length;
          main.innerHTML = pageHead('Albums', waiting || failed || !albums.length ? null : state.focus || lp.fav ? `${fmtCount(shown.length)} of ${fmtCount(albums.length)}` : albums.length, (albums.length > 12 ? filterBox('Filter albums', !shown.length) : '') + headAddMusic(albums.length || songs)) + (albums.length ? focusChips(albums) + listControls('albums', lp, letters) : '') + (shown.length ? '<div class="grid" id="albumgrid"></div>' : albums.length ? (waiting ? `<div id="albumswait">${emptyState('disc', 'Getting your bookmarks…', 'They show here as soon as they are in.')}</div>` : failed ? `<div id="albumsfavfail" role="alert">${emptyState('disc', 'Couldn’t get your bookmarks', favFailed.message || 'The node didn’t answer.', { id: 'albumsfavretry', label: 'Try again' })}</div>` : emptyState('disc', ...albumsNone(lp.fav, state.focus, lp.fav && albums.some(albumFav)))) : songs ? emptyState('disc', 'No albums yet', `${songs === 1 ? 'The song in the library has no album name in its tags' : `The ${fmtCount(songs)} songs in the library have no album name in their tags`}. Albums come from the tags of scanned files.`, { view: 'tracks', label: 'Open Songs' })
            : emptyState('disc', 'No albums yet', ...noMusicYet('Albums')));
          $$('[data-focus]', main).forEach((b) => b.onclick = () => { state.focus = b.dataset.focus; return renderSortedList(b, `[data-focus="${b.dataset.focus}"]`); });
          const ls = $('[data-lsort]', main); if (ls) ls.onchange = () => { setListPref('albums', { ...lp, sort: ls.value }); return renderSortedList(ls); };
          const lf = $('[data-lfav]', main); if (lf) lf.onclick = () => { setListPref('albums', { ...lp, fav: !lp.fav }); return renderSortedList(lf, '[data-lfav]'); };
          // (Try again is busy until the bookmarks are in. Then the focus goes to the first album, or to the
          // Bookmarks filter when none is there; failing again, back on Try again)
          const fr = $('#albumsfavretry', main);
          if (fr) fr.onclick = () => { const gen = navGen; return retryPage(async () => {
            const fl = loadFavourites();
            let t; await Promise.race([fl.catch(() => {}), new Promise((ok) => { t = setTimeout(ok, PL_READ_MS); })]); clearTimeout(t);
            if (!fl.done && favLoad === fl) {
              fl.done = true; fl.error = new Error('The node didn’t answer in time.'); favRedraw = fl;
              const clear = () => { if (favLoad === fl) { fl.error = null; favRedraw = null; if (state.view === 'albums' && listPref('albums').fav) render(); } };
              fl.then(clear, () => { if (favLoad === fl) favRedraw = null; });
            }
            if (gen === navGen) await render();
          }, () => ['#albumsfavretry', '#albumgrid .tile', '[data-lfav]'].map((q) => firstShown(q, main)).find(Boolean), fr); };
          const grid = $('#albumgrid');
          if (grid) {
            let stop = () => {};
            const draw = (list) => { stop(); grid.innerHTML = ''; stop = growItems(grid, list, (part) => part.map(tile).join(''), bindTiles, 120, Math.max(120, kept ? kept.n : 0)); };
            draw(shown);
            const none = filterNone(grid, 'album', kept && kept.none);
            const f = $('#filter');
            const matches = () => { const q = (f?.value || '').trim().toLowerCase(); return q ? shown.filter((a) => `${a.title} ${a.album_artist || ''} ${a.year || ''}`.toLowerCase().includes(q)) : shown; };
            // A–Z: the matches from that letter on (the grid draws as you scroll)
            const az = azJump(lp.sort === 'artist' ? (a) => firstLetter(a.album_artist) : (a) => firstLetter(a.title), matches, draw, none);
            if (f) {
              f.oninput = () => { const q = f.value.trim(); const list = matches(); draw(list); az(list); none(q, list.length); const c = $('.page-head .count'); if (c) c.dataset.filtered = q ? `${fmtCount(list.length)} shown` : ''; };
              clearOnEsc(f);
            }
          }
          state.drawnPage = 'albums'; if (kept) kept.done();
          break;
        }
        case 'artists': {
          const mine = listMine = ++pageGen.artists;
          const again = redrawing('artists'); if (!again) loading();
          const artistList = await api('GET', '/library/artists');
          if (listStale('artists', mine)) return;
          pageShown.artists = mine; state.artists = artistList;
          const alp = listPref('artists');
          const artistsSorted = sortList('artists', state.artists, alp.sort || 'name');
          const aletters = (alp.sort || 'name') === 'name' && artistsSorted.length > 40 ? [...new Set(artistsSorted.map((a) => firstLetter(a.name)))] : [];
          const kept = keepList('artists', again, '#artistlist [data-artist]');
          main.innerHTML = pageHead('Artists', state.artists.length, state.artists.length > 12 ? filterBox('Filter artists') : '') + (state.artists.length ? listControls('artists', alp, aletters) + '<div class="list" id="artistlist"></div>' : emptyState('artist', 'No artists yet', ...noMusicYet('Artists')));
          const alist = $('#artistlist');
          if (alist) {
            const bindRows = () => bindArtistRows(alist);
            let stop = () => {};
            const draw = (list) => { stop(); alist.innerHTML = ''; stop = growItems(alist, list, (part) => part.map(artistRow).join(''), bindRows, 150, Math.max(150, kept ? kept.n : 0)); };
            draw(artistsSorted);
            const none = filterNone(alist, 'artist', kept && kept.none);
            const f = $('#filter');
            const matches = () => { const q = (f?.value || '').trim().toLowerCase(); return q ? artistsSorted.filter((a) => a.name.toLowerCase().includes(q)) : artistsSorted; };
            const az = azJump((a) => firstLetter(a.name), matches, draw, none);
            const als = $('[data-lsort]', main); if (als) als.onchange = () => { setListPref('artists', { ...alp, sort: als.value }); return renderSortedList(als); };
            if (f) {
              f.oninput = () => { const q = f.value.trim(); const list = matches(); draw(list); az(list); none(q, list.length); const c = $('.page-head .count'); if (c) c.dataset.filtered = q ? `${fmtCount(list.length)} shown` : ''; };
              clearOnEsc(f);
            }
          }
          state.drawnPage = 'artists'; if (kept) kept.done();
          break;
        }
        case 'identify': {
          // "Wrong match?" from a song or album menu: those songs' matches
          if (state.viewArg && Array.isArray(state.viewArg.fix) && state.viewArg.fix.length) { await renderFixMatches(state.viewArg.fix, !!state.viewArg.unmatched); break; }
          // Album review: each folder's songs together, every song with its own options and
          // evidence. A song with one strong option is offered ticked; a song whose options
          // disagree waits for the owner's pick. Confirm stores the album's choices in one go,
          // or none when one went stale (409: reload).
          // Every await checks this is still the view it drew (leaving, or leaving and coming
          // back, starts a new one): an answer that comes late draws nothing
          const gen = state.idGen = (state.idGen || 0) + 1;
          const live = () => state.view === 'identify' && state.idGen === gen;
          // Something at once while the first page comes (owner, 2026-11-04: no answer for long),
          // in the page's own shape: its header, the line that explains it, rows where the list comes
          // (owner, 2026-11-08: a grid of covers first, then a list, then the header pushed it down)
          const idHow = (files, done = false) => `<details class="idhow small"><summary class="muted">How confirming works</summary><p class="muted${done ? ' idintro' : ''}">Each folder as an album, every song with what MusicBrainz knows about it. Ticked songs are only proposed: nothing is stored until you press Confirm. A confirmed match becomes the song's identity.${files ? ` ${esc(files)}` : ''}</p></details>`;
          main.innerHTML = pageHead('Confirm matches', null, '<button class="btn ghost" id="idskipall" disabled title="Leave every unsure song as it is">Skip all unsure</button>') + idHow('') + '<p class="muted small idloading" role="status">Loading the matches to confirm…</p>' + rowSkeleton(6);
          const [page, st] = await Promise.all([api('GET', '/library/suggestions/albums?limit=50'), api('GET', '/library/identify').catch(() => null)]);
          if (!live()) return;
          // Paged by folder: "Show more" asks for the albums after the last one shown, so albums
          // confirmed meanwhile don't make it skip any (an older node pages by offset)
          const cursor = (p) => (p.next_after != null ? `after=${encodeURIComponent(p.next_after)}` : p.next != null ? `offset=${p.next}` : null);
          const albums = page.albums.slice(); let next = cursor(page);
          // The owner's choice per song, kept while more albums load (a song not touched shows what is offered)
          const choices = new Map();
          let listGen = 0; // bumped when the list is cleared (Skip all): older answers are dropped
          // One change at a time per album (Leave as is, Confirm, Not this), and none while Skip all runs
          // (nor Skip all while one does): two answers would take the same songs off the count, and the
          // later toast would replace the first one's Undo. The other buttons wait meanwhile; the pressed
          // one keeps the focus (busy() marks it)
          const locked = new Map(); // album index, or 'all', → the button pressed
          const isLocked = (ai) => locked.has(ai) || locked.has('all');
          const lockSec = (sec) => { const ai = Number(sec.dataset.album); const by = locked.get(ai) || locked.get('all'); $$('[data-skip],[data-reject]', sec).forEach((b) => { b.disabled = !!by && b !== by; }); if (sec.relabel) sec.relabel(); };
          const hold = (k, by) => {
            if (by) locked.set(k, by); else locked.delete(k);
            if (!live()) return;
            (k === 'all' ? $$('[data-album]', main) : $$(`[data-album="${k}"]`, main)).forEach(lockSec);
            const ska = $('#idskipall', main); if (ska) ska.disabled = [...locked.values()].some((b) => b !== ska);
          };
          // Undo of a skip: the page is loaded again when it is still the one on screen (any generation)
          const undoSkip = (body) => async () => { const u = await unskipSongs(body); toast(`${countOf(u.restored, 'songs')} back for review`); if (state.view === 'identify') { setView('identify', undefined, 'replace'); focusReview(); } else if ($('#idbox')) renderIdentify(); };
          const MAX_CONFIRM = 500;
          const how = (o) => (o.source === 'fingerprint' ? 'audio fingerprint' : o.source === 'album' ? 'the folder as an album' : 'search by tags');
          const holdWhy = { search: 'found by its title and artist only', weak: 'a weak match', other_release: 'on another release than the rest of the album' };
          const isChecked = (g, value) => (choices.has(g.track.id) ? choices.get(g.track.id) === value : String(g.pick == null ? '' : g.pick) === value);
          // What Confirm does to the files depends on "Write IDs into my files": said as it is set
          const files = !st ? 'With "Write IDs into my files" on (Your library › Node library › Identify), its MusicBrainz IDs are also written into the file.'
            : st.write_ids ? '"Write IDs into my files" is on, so its MusicBrainz IDs are also written into the file (its tags are backed up first).'
              : 'It is stored in the node; your files stay as they are ("Write IDs into my files" is off).';
          const albumHtml = (a, ai) => {
            const head = `${esc(a.album || a.key.split('/').filter(Boolean).slice(-1)[0] || 'Library')}${a.artist ? ` <span class="muted small">${esc(a.artist)}</span>` : ''}`;
            const parts = [countOf(a.songs.length, 'songs'), a.ready ? `${a.ready} ready` : '', a.conflicts ? `${a.conflicts} need${a.conflicts === 1 ? 's' : ''} your pick` : ''].filter(Boolean).join(' · ');
            const rel = a.release ? `<p class="muted small idrel">${a.release.songs} of ${a.songs.length} have an option on <a href="https://musicbrainz.org/release/${esc(a.release.mbid)}" target="_blank" rel="noopener">${esc(a.release.title || 'one release')} ${icon('external')}</a>. Nothing is chosen for you by it.</p>` : '';
            const songs = a.songs.map((g) => {
              const t = g.track; const name = `pick-${t.id}`;
              // The radio is named by its label, which holds the option alone; the link and
              // "Not this" sit beside it, not inside it
              const opts = g.options.map((o) => `<div class="idopt idpick"><input type="radio" id="idopt-${o.id}" name="${name}" value="${o.id}" data-rec="${esc(o.recording_mbid)}" ${isChecked(g, String(o.id)) ? 'checked' : ''}><label class="grow" for="idopt-${o.id}"><span class="name">${esc(recTitle(o))} <span class="muted small">${esc(o.artist || '')}</span></span><span class="sub">${o.release_title ? esc(o.release_title) + ' · ' : ''}${how(o)} · ${Math.round(o.score * 100)}%</span></label><a class="idmb small" href="https://musicbrainz.org/recording/${esc(o.recording_mbid)}" target="_blank" rel="noopener" aria-label="${esc(`${recTitle(o)} on MusicBrainz`)}">MusicBrainz ${icon('external')}</a><button class="btn ghost sm" type="button" data-reject="${o.id}" data-track="${t.id}" data-rec="${esc(o.recording_mbid)}" aria-label="${esc(`Not ${o.title || 'this recording'}`)}">Not this</button></div>`).join('');
              const note = g.status === 'conflict' ? '<p class="small warn-text idhold">These disagree: pick one, or leave it for later.</p>' : g.hold ? `<p class="small muted idhold">Not ticked: ${esc(holdWhy[g.hold] || g.hold)}.</p>` : '';
              return `<div class="idrow" data-track="${t.id}" data-status="${esc(g.status)}"><div class="idfile"><div class="name">${t.track_no ? `<span class="muted">${t.track_no}.</span> ` : ''}${esc(songTitle(t))}</div><div class="sub">${esc([artists(t), t.duration_ms ? fmt(t.duration_ms) : ''].filter(Boolean).join(' · '))}</div>${t.file.path ? `<details class="idpath small muted"><summary title="${esc(t.file.path)}"><span class="idfilename">${esc(t.file.path.split('/').pop())}</span></summary><span>${esc(t.file.path)}</span></details>` : ''}${note}</div><div class="idopts" role="radiogroup" aria-label="${esc(songTitle(t))}">${opts}<div class="idopt idpick idlater"><input type="radio" id="idlater-${t.id}" name="${name}" value="" ${isChecked(g, '') ? 'checked' : ''}><label class="grow small muted" for="idlater-${t.id}">Leave for later</label></div></div></div>`;
            }).join('');
            if (!a.songs.length) return '';
            return `<section class="section idalbum" data-album="${ai}"><div class="section-head"><h3>${head}</h3><span class="muted small">${parts}</span></div>${rel}<div class="list">${songs}</div><div class="actions idconfirm"><button class="btn ghost" type="button" data-skip="${ai}" title="Leave these songs as they are: they play and show as usual, and Identify again leaves them alone">Leave as is</button><button class="btn primary" type="button" data-confirm="${ai}"></button><span class="small muted" role="status" data-confirm-out="${ai}"></span></div></section>`;
          };
          const draw = () => {
            const hasList = albums.some((a) => a.songs.length) || next != null;
            main.innerHTML = pageHead('Confirm matches', page.songs, page.songs ? '<button class="btn ghost" id="idskipall" title="Leave every unsure song as it is">Skip all unsure</button>' : '') + (hasList ? `${idHow(files, true)}${albums.map(albumHtml).join('')}${next != null ? '<div class="actions"><button class="btn" type="button" id="idmore">Show more albums</button></div>' : ''}` : emptyState('search', 'Nothing to confirm', 'Unsure matches from Identify (Your library › Node library) show up here.', { id: 'idopen', label: 'Open Identify' }));
            $$('[data-album]', main).forEach(wire);
            const ido = $('#idopen'); if (ido) ido.onclick = openIdentify;
            const ska = $('#idskipall'); if (ska) ska.onclick = (ev) => { if (locked.size) return undefined; hold('all', ska); return busy(ska, async () => { let r; try { r = await api('POST', '/library/suggestions/skip', { all: true }); } catch (e) { hold('all', null); throw noRoute(e); } const ub = toast(`${countOf(r.skipped, 'songs')} left as they are`, '', { label: undoLabel(r), run: undoSkip({ all: true }) }); if (!live()) return; listGen++; albums.forEach((a) => { a.songs = []; }); page.songs = 0; next = null; hold('all', null); draw(); focusUndo(ub); }, ev); };
            // (a "Show more" answer that comes after Skip all is for a list that is gone)
            const more = $('#idmore'); if (more) more.onclick = async () => { more.disabled = true; const gen = listGen; try { const p = await api('GET', `/library/suggestions/albums?limit=50&${next}`); if (!live() || gen !== listGen) return; albums.push(...p.albums.filter((a) => !albums.some((x) => x.key === a.key))); next = cursor(p); draw(); } catch (e) { if (!live() || gen !== listGen) return; toast(e.message, 'error'); more.disabled = false; } };
          };
          // One album drawn again from what is known here, after a confirm or a "Not this" (the
          // rest of the page, its choices and where it is scrolled stay; nothing is fetched)
          const redraw = (ai) => {
            const sec = $(`[data-album="${ai}"]`, main); if (!sec) return;
            const html = albumHtml(albums[ai], ai);
            if (!html) { sec.remove(); } else { sec.insertAdjacentHTML('afterend', html); sec.remove(); wire($(`[data-album="${ai}"]`, main)); }
            const count = $('.page-head .count', main); if (count) count.textContent = fmtCount(page.songs);
            if (!albums.some((a) => a.songs.length) && next == null) draw();
            else if (!albums.some((a) => a.songs.length)) { const m = $('#idmore'); if (m) m.click(); }
          };
          const chosen = (sec) => $$('.idrow', sec).map((row) => { const r = $('input[type=radio]:checked', row); return r && r.value ? { track_id: Number(row.dataset.track), suggestion_id: Number(r.value), recording_mbid: r.dataset.rec } : null; }).filter(Boolean);
          const wire = (sec) => {
            const btn = $('[data-confirm]', sec); const out = $('[data-confirm-out]', sec);
            // Leave as is: this album's unsure songs are marked reviewed without an identity; undoable
            const skipBtn = $('[data-skip]', sec); if (skipBtn) skipBtn.onclick = (ev) => { const ai = Number(sec.dataset.album); if (isLocked(ai)) return undefined; hold(ai, skipBtn); return busy(skipBtn, async () => {
              const a = albums[ai]; const key = a.key; const nSongs = a.songs.length;
              let r; try { r = await api('POST', '/library/suggestions/skip', { albums: [key] }); } catch (e) { hold(ai, null); throw noRoute(e); }
              // (the toast and its Undo come even when the page was left meanwhile: the songs are skipped)
              // (the node's unskip of an album brings back every song of it left as it is, earlier ones too)
              const ub = toast(`${countOf(r.skipped != null ? r.skipped : nSongs, 'songs')} left as they are`, '', { label: 'Undo (this album’s skipped songs)', run: undoSkip({ albums: [key] }) });
              if (!live()) return;
              a.songs.forEach((g) => choices.delete(g.track.id)); a.songs = []; a.ready = 0; a.conflicts = 0;
              page.songs = Math.max(0, page.songs - nSongs);
              hold(ai, null); redraw(ai); focusUndo(ub);
            }, ev); };
            // More than one batch takes: the first ones are confirmed (all of them or none), the rest stay
            const label = () => { const n = chosen(sec).length; btn.textContent = !n ? 'Nothing chosen' : n > MAX_CONFIRM ? `Confirm the first ${MAX_CONFIRM} of ${n}` : `Confirm ${countOf(n, 'songs')}`; btn.disabled = !n || isLocked(Number(sec.dataset.album)); };
            // (a list gone stale keeps its "Reload this list"; it waits like the rest)
            sec.relabel = () => { if (sec.dataset.stale) btn.disabled = isLocked(Number(sec.dataset.album)); else label(); };
            lockSec(sec); $$('input[type=radio]', sec).forEach((r) => r.onchange = () => { choices.set(Number(r.name.slice(5)), r.value); label(); });
            btn.onclick = async () => {
              const ai = Number(sec.dataset.album); if (isLocked(ai)) return;
              const batch = chosen(sec).slice(0, MAX_CONFIRM); if (!batch.length) return; hold(ai, btn); btn.disabled = true; out.textContent = 'Confirming…';
              try {
                const r = await api('POST', '/library/suggestions/confirm', { choices: batch });
                const skipped = (r.files && r.files.skipped) || [];
                toast(`${countOf(r.count, 'songs')} identified${skipped.length ? `; IDs not written into ${countOf(skipped.length, 'files')} (${skipped[0].reason})` : ''}${r.files && r.files.error ? `; IDs not written: ${r.files.error}` : ''}`, skipped.length || (r.files && r.files.error) ? 'error' : '');
                if (!live()) return;
                // The confirmed songs leave this album; the page isn't loaded again
                const done = new Set(r.confirmed || batch.map((c) => c.track_id));
                const a = albums[ai];
                a.songs = a.songs.filter((g) => !done.has(g.track.id)); done.forEach((id) => choices.delete(id));
                a.ready = a.songs.filter((g) => g.pick != null).length; a.conflicts = a.songs.filter((g) => g.status === 'conflict').length;
                page.songs = Math.max(0, page.songs - done.size);
                hold(ai, null); redraw(ai);
              } catch (e) {
                if (!live()) return;
                const stale = (e.body && e.body.stale) || [];
                stale.forEach((x) => { const row = $(`.idrow[data-track="${x.track_id}"]`, sec); if (row) row.classList.add('idstale'); });
                if (stale.length) sec.dataset.stale = '1';
                hold(ai, null);
                out.textContent = e.message; out.classList.add('warn-text'); btn.disabled = false;
                if (stale.length) { btn.textContent = 'Reload this list'; btn.onclick = () => render(); }
              }
            };
            // "Not this" names the song and recording the page shows: one changed meanwhile is refused
            $$('[data-reject]', sec).forEach((b) => b.onclick = async (ev) => {
              ev.preventDefault();
              const ai = Number(sec.dataset.album); if (isLocked(ai)) return;
              hold(ai, b);
              try {
                await api('DELETE', `/library/suggestions/${b.dataset.reject}?track_id=${encodeURIComponent(b.dataset.track)}&recording_mbid=${encodeURIComponent(b.dataset.rec)}`);
                if (!live()) return;
                hold(ai, null);
                // That option leaves its song; a song with none left leaves the album
                const a = albums[ai]; const tid = Number(b.dataset.track); const sid = Number(b.dataset.reject);
                const g = a.songs.find((x) => x.track.id === tid);
                if (g) {
                  g.options = g.options.filter((o) => o.id !== sid);
                  if (choices.get(tid) === String(sid)) choices.delete(tid);
                  if (g.pick === sid) g.pick = null;
                  if (g.options.length === 1 && g.status === 'conflict') g.status = 'single';
                  if (!g.options.length) { a.songs = a.songs.filter((x) => x !== g); page.songs = Math.max(0, page.songs - 1); }
                  a.ready = a.songs.filter((x) => x.pick != null).length; a.conflicts = a.songs.filter((x) => x.status === 'conflict').length;
                }
                redraw(ai);
              } catch (e) { hold(ai, null); toast(e.message, 'error'); }
            });
          };
          // From an album page ("Match this album to tag it"): to its folder, when it waits among these
          // (once: a later redraw of the list stays where the owner is)
          const want = state.viewArg && state.viewArg.tracks;
          if (want && want.length) {
            // Not among them (nothing waits for it, or it is further down the list): its songs' own page in
            // this one's place, with their open options and a MusicBrainz search for each (before: "Nothing to
            // confirm", or a note to look further down; the way on was ⋯ › Wrong match?…)
            const wanted = new Set(want.map(Number));
            if (!albums.some((a) => a.songs.some((g) => wanted.has(g.track.id)))) { setView('identify', { fix: [...wanted].slice(0, 500), unmatched: true }, 'replace'); break; }
          }
          draw();
          if (want && want.length) {
            state.viewArg = { ...state.viewArg, tracks: null };
            try { history.replaceState({ ...(history.state || {}), arg: histArg('identify', state.viewArg) }, '', location.pathname + location.search); } catch { /* sandboxed */ }
            const row = want.map((t) => $(`.idrow[data-track="${Number(t)}"]`, main)).find(Boolean); const sec = row && row.closest('.idalbum');
            if (sec) { sec.scrollIntoView({ block: 'start' }); const h = $('h3', sec); if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); } }
          }
          break;
        }
        case 'genres': {
          const again = redrawing('genres');
          if (!again) loading();
          const genresMine = state.genresDraw = (state.genresDraw || 0) + 1;
          const staleGenres = () => state.view !== 'genres' || state.genresDraw !== genresMine;
          drawStale = staleGenres;
          // One tag idea: your Pubky tags and the genres in your files' metadata, side by side. Tags the
          // owner's node couldn't read say so with Try again, not "No tags yet" as if there were none
          // (a listener is always refused /tags, and a node without tags has none to read: theirs stays as it was)
          let tagsUnread = null; const tagsSeq = ++genreSaves.tagsRead; // (a tags re-read from before this draw doesn't draw over it)
          // (the publish switch's saves when the setting is read: one sent or on its way since, and this
          // answer may be from before it was applied)
          const saveSeq = genreSaves.seq; const saveOpen = genreSaves.open;
          let genres; let mine; let ns;
          try {
            [genres, mine, ns] = await Promise.all([
              api('GET', '/library/genres'),
              api('GET', '/tags?include_pending=1').then((r) => r.tags || []).catch((e) => { tagsUnread = e; return []; }),
              api('GET', '/node/settings').catch(() => ({})),
            ]);
          } catch (e) {
            if (staleGenres()) return;
            if (!again) throw e;
            state.redrawFailed = true; toast(e.message, 'error'); return;
          }
          if (staleGenres()) return;
          // No genres: as on Albums, with songs it says their tags have none and opens Songs; with no
          // songs (or no answer about them) the owner gets Add music, as on Songs, Albums and Artists
          const songs = genres.length ? 0 : await api('GET', '/library/stats').then((st) => st.tracks || 0, () => null);
          if (staleGenres()) return;
          // Publishing the files' genres is the owner's setting (the node refuses a listener's), and with
          // no songs there is nothing to publish: then it waits until there is, unless it is already on
          // (so it can still be turned off) or the node didn't say how many songs it has
          // An on/off that saves at once: a switch row as in Settings, not a bare checkbox. Drawn while a
          // save is on its way: the newest change, busy until the switch is set; drawn from a read older
          // than the last save: the value that save left (the read may be from before it was applied)
          const gs = genreSaves; const fresh = !saveOpen && !gs.open && gs.seq === saveSeq;
          if (fresh && typeof ns.genre_tags === 'boolean') gs.accepted = gs.shown = ns.genre_tags; // (not from a read that failed)
          const pubOn = fresh ? !!ns.genre_tags : gs.open ? gs.wanted : gs.shown;
          const pubBox = isOwner() && (genres.length || songs !== 0 || pubOn) ? `<div class="set-rows genre-pub"><div class="set-row"><div class="set-label"><div class="set-name" id="genretags-name">Publish my files’ genres as tags</div><p class="set-help">Public on Pubky, on songs that are matched.</p></div><div class="set-ctl"><input type="checkbox" class="switch" role="switch" id="genretags" ${pubOn ? 'checked' : ''} aria-labelledby="genretags-name"></div></div></div>` : '';
          // (the chips alone: drawn again in place once turning the switch on has made the genres tags)
          const myTags = (list, unread) => {
            const byLabel = new Map();
            for (const t of list) {
              const l = cleanTag(t && t.label);
              if (!l) continue;
              let entry = byLabel.get(l);
              if (!entry) { entry = { uris: new Set(), n: 0 }; byLabel.set(l, entry); }
              if (t.uri) entry.uris.add(t.uri); else entry.n++;
            }
            const counts = [...byLabel.entries()].map(([l, e]) => [l, e.uris.size + e.n]).sort((a, b) => b[1] - a[1]);
            const chips = counts.length ? `<div class="chips">${counts.map(([l, n]) => tagChip(l, { own: true, count: n, attrs: `data-mytag="${esc(l)}"`, title: `Your tag · ${countOf(n, 'items')}` })).join('')}</div>` : '';
            const fail = unread && canTag() ? failedHtml({ message: `Couldn’t read your Pubky tags: ${unread.message || unread}` }) : '';
            return chips || fail ? chips + fail : '<p class="muted small">No tags yet. Use ⋯ › Tag… on a song, album or artist, or + Tag… on a collection page.</p>';
          };
          const newerTags = genreSaves.latestTags && genreSaves.latestTags.n > tagsSeq ? genreSaves.latestTags.tags : null;
          const newerErr = genreSaves.tagsError && genreSaves.tagsError.n > tagsSeq ? genreSaves.tagsError.error : null;
          if (!newerTags && !tagsUnread && (!genreSaves.latestTags || tagsSeq > genreSaves.latestTags.n)) genreSaves.latestTags = null;
          if (!newerErr && (!genreSaves.tagsError || tagsSeq > genreSaves.tagsError.n)) genreSaves.tagsError = null;
          const tagsSec = `<section class="section"><div class="section-head"><h3>Your Pubky tags</h3><span class="muted small">public, on your homeserver</span>${canTag() ? '<button type="button" class="btn sm" id="openmytags">Manage tags</button>' : ''}</div><div id="mytags">${myTags(newerTags || mine, newerErr || (newerTags ? null : tagsUnread))}</div>${pubBox}</section>`;
          const genresHead = `<div class="section-head"${genres.length > 12 ? ' id="genreshead"' : ''}><h3>From your files</h3><span class="muted small">the genres in your files' metadata</span>${genres.length > 12 ? `<span class="count" data-filtered=""></span>${filterBox('Filter genres')}` : ''}</div>`;
          const oldFilter = again ? $('#filter', main) : null;
          const oldFilterState = oldFilter ? { value: oldFilter.value, start: oldFilter.selectionStart, end: oldFilter.selectionEnd, dir: oldFilter.selectionDirection || 'none' } : null;
          const oldNone = again ? ($('.filter-none', main)?.textContent || '') : '';
          const hadFocus = again && main.contains(document.activeElement);
          const place = again ? keepPlace() : null;
          main.innerHTML = pageHead('Genres', genres.length) + tagsSec + `<section class="section">${genresHead}` + (genres.length ? `<div class="cards genres">${genres.map((g) => `<button class="card genre" data-genre="${g.id}" style="--h:${hue(g.name)}"><h3 style="margin-bottom:4px">${esc(g.name)}</h3><div class="muted small">${g.albums} album${g.albums === 1 ? '' : 's'} · ${countOf(g.tracks, 'songs')}</div></button>`).join('')}</div>` : songs ? emptyState('genre', 'No genres yet', `${songs === 1 ? 'The song in the library has no genre in its tags' : `The ${fmtCount(songs)} songs in the library have no genre in their tags`}. Genres come from the tags of scanned files.`, { view: 'tracks', label: 'Open Songs' }) : emptyState('genre', 'No genres yet', ...noMusicYet('Genres')));
          main.insertAdjacentHTML('beforeend', '</section>');
          $$('[data-genre]', main).forEach((b) => b.onclick = () => setView('genre', Number(b.dataset.genre)));
          // Past a dozen genres a filter in the "From your files" head (so on a phone the matching
          // cards sit right below it instead of under Your Pubky tags): the cards whose name has what
          // is typed (all are drawn, so the others are hidden), the count says how many show, and a
          // line says when none does; Escape empties it
          { const f = $('#filter', main); const grid = $('.cards', main); if (f && grid) {
            if (oldFilterState && oldFilterState.value) f.value = oldFilterState.value;
            const cards = $$('[data-genre]', grid).map((el, k) => [el, String(genres[k].name || '').toLowerCase()]);
            const none = filterNone(grid, 'genre', oldNone);
            const applyFilter = () => { const q = f.value.trim(); const lq = q.toLowerCase(); let n = 0; for (const [el, name] of cards) { el.hidden = !name.includes(lq); if (!el.hidden) n++; } none(q, n); const shown = q ? `${fmtCount(n)} shown` : ''; $$('.page-head .count, #genreshead .count', main).forEach((c) => { c.dataset.filtered = shown; }); };
            f.oninput = applyFilter;
            clearOnEsc(f, applyFilter);
            if (f.value.trim()) applyFilter(); else none('', 0);
          } }
          const openTags = () => $$('[data-mytag]', main).forEach((b) => b.onclick = () => setView('discover', { tag: b.dataset.mytag }));
          openTags();
          { const mt = $('#openmytags', main); if (mt) mt.onclick = () => setView('tags'); }
          // The tags read again after a save turning it on: numbered, so only the newest answer draws
          // (one from before quick saves or a redraw that comes in last is dropped), and the focus on
          // a chip (or on Try again) stays on it. A read that fails keeps the chips shown and says so
          // under them, with Try again (it said nothing: "No tags yet" stayed)
          const readMine = () => {
            const n = ++genreSaves.tagsRead;
            const drawn = (draw) => {
              const box = $('#mytags', main); if (state.view !== 'genres' || !box || n !== genreSaves.tagsRead) return;
              const a = document.activeElement;
              const at = a && box.contains(a) ? (a.dataset.mytag != null ? `[data-mytag="${CSS.escape(a.dataset.mytag)}"]` : a.matches('[data-retry]') ? '[data-retry]' : null) : null;
              box.innerHTML = draw(box); openTags();
              const r = $('[data-retry]', box); if (r) r.onclick = (ev) => busy(r, readMine, ev);
              // (the chip or Try again it was on gone: the first chip, else the switch below, else the section heading)
              const f = at && ($(at, box) || $('[data-mytag]', box) || $('#genretags', main));
              if (f) f.focus();
              else if (at) focusPage(box.closest('.section')?.querySelector('h3') || pageHeading());
            };
            // (a node that doesn't offer tags: nothing to try again, the chips stay as they were)
            return api('GET', '/tags?include_pending=1').then((r) => { const tags = r.tags || []; if (!genreSaves.latestTags || n > genreSaves.latestTags.n) genreSaves.latestTags = { n, tags }; if (genreSaves.tagsError && n > genreSaves.tagsError.n) genreSaves.tagsError = null; drawn(() => myTags(tags, null)); }, (e) => { if (offers('tags')) { if ((!genreSaves.latestTags || n > genreSaves.latestTags.n) && (!genreSaves.tagsError || n > genreSaves.tagsError.n)) genreSaves.tagsError = { n, error: e }; drawn((box) => (box.querySelector('.chips')?.outerHTML || '') + failedHtml({ message: `Couldn’t read your Pubky tags: ${e.message || e}` })); } });
          };
          // The notice drawn with the page when its tags couldn't be read: Try again reads them again
          // in place too, as after a save (the page isn't drawn again from its skeleton)
          { const r = $('#mytags [data-retry]', main); if (r) r.onclick = (ev) => busy(r, readMine, ev); }
          // Saved where it stands, as Settings' switches are: no redraw, so the page doesn't flash and
          // the keyboard stays on the switch. Turned on, the node makes the genres tags at once: the
          // tags above are read again and only their chips drawn anew. Quick changes send a save
          // each; once the last is in, the switch shows the newest change when all were saved, and
          // what the node has when one failed (read again; that read failing too, the value of the
          // last save the node accepted), never simply flipped back. The page drawn again meanwhile:
          // the switch on screen now is the one set (the saves are counted across draws, genreSaves).
          // The pressed switch is busy until then (busy(), as every change is); one drawn meanwhile too
          const gt = $('#genretags');
          if (gt) {
            if (gs.open) busy(gt, () => gs.idle);
            gt.onchange = async () => {
              const on = gt.checked; gs.wanted = on; gs.seq++; gs.saving++;
              if (!gs.open) { gs.open = true; gs.idle = new Promise((res) => { gs.settle = res; }); }
              try {
                await api('PUT', '/node/settings', { genre_tags: on }); gs.accepted = on;
                toast(on ? 'Your files\u2019 genres are now tags on matched songs; they go to Pubky with the next sync' : 'New genres won\u2019t be published; the tags already made stay (remove them on each song)');
                if (on) readMine();
              } catch (e) { gs.failed = true; toast(e.message, 'error'); }
              if (--gs.saving) return;
              const last = gs.seq; let now = gs.wanted;
              if (gs.failed) {
                gs.failed = false; now = gs.accepted;
                const read = await api('GET', '/node/settings').catch(() => null);
                if (gs.saving || gs.seq !== last) return; // (changed again meanwhile: that save sets it once it is in)
                if (read && typeof read.genre_tags === 'boolean') now = gs.accepted = read.genre_tags;
              }
              const sw = state.view === 'genres' && $('#genretags', main); if (sw) sw.checked = now;
              gs.open = false; gs.shown = now; gs.settle();
            };
          }
          state.drawnPage = 'genres';
          if (place) {
            place();
            const fEl = $('#filter', main);
            if (oldFilterState && fEl && fEl.value && document.activeElement === fEl) {
              try { fEl.setSelectionRange(oldFilterState.start, oldFilterState.end, oldFilterState.dir); } catch { /* no caret */ }
            }
          }
          if (hadFocus && lostFocus() && !menuFocusHold) {
            const pick = ['#mytags [data-mytag]', '#mytags [data-retry]', '#openmytags', '#genretags', '#genreshead #filter', '[data-genre]', '.empty > .btn']
              .map((q) => $$(q, main).find((el) => el.getClientRects().length > 0 && !el.closest('[hidden]') && !el.disabled && getComputedStyle(el).visibility !== 'hidden'))
              .find(Boolean);
            if (pick) pick.focus({ preventScroll: true });
            else { const h = $('.page-head h2', main); if (h) focusPage(h); }
          }
          break;
        }
        case 'genre': {
          const mine = listMine = ++pageGen.genre;
          const libGen = state.libGen || 0;
          let d;
          try { d = await api('GET', `/library/genres/${state.viewArg}`); } catch (e) {
            // (drawn already and only this read again failed: the page and its ticks stay, with the reason said)
            if (e.status === 404 || !redrawing('genre') || listStale('genre', mine)) throw e;
            state.redrawFailed = true; toast(e.message, 'error'); return;
          }
          if (listStale('genre', mine)) return; // (an older answer after a newer one)
          pageShown.genre = mine;
          const place = redrawing('genre') ? keepPlace() : null;
          main.innerHTML = backBtn('genres', 'Genres') + `<div class="page-head"><div><div class="eyebrow">Genre</div><h1>${esc(d.genre.name)}</h1><div class="muted">${countOf(d.genre.albums, 'albums')} · ${countOf(d.genre.tracks, 'songs')}</div></div><div class="actions"><button class="btn primary" id="gplay"${d.tracks.length ? '' : ' disabled'}>${icon('play')} Play all</button>${d.tracks.length > 1 ? `<button class="btn" id="gshuffle">${icon('shuffle')} Shuffle</button>` : ''}</div></div>`
            + (d.albums.length ? `<section class="section"><div class="section-head"><h3>Albums</h3></div>${albumGrid(d.albums)}</section>` : '')
            + `<section class="section" id="gsongs"><div class="section-head"><h3>Songs</h3></div>${trackRows(d.tracks, { key: 'genre', libGen })}</section>`;
          lists.genre = d.tracks;
          if (d.tracks.length) enableSelect($('#gsongs', main), trackSelectItems(d.tracks));
          $('#gplay').onclick = () => playTracks(d.tracks, true, 'end', { shuffle: false }); const gsh = $('#gshuffle'); if (gsh) gsh.onclick = () => playTracks(d.tracks, true, 'end', { shuffle: true });
          state.drawnPage = 'genre';
          if (place) place();
          break;
        }
        case 'tracks': {
          // Drawn again where it stands (the library changed: a scan ended, a playlist was edited
          // on another device): the songs that were listed are read again and put in at once, a
          // filter's matches too, so the page is neither emptied nor back at its top
          const again = redrawing('tracks');
          // One read at a time while it is drawn again: a change that comes during a read is drawn
          // once that read is in (thrown away for each newer one, a read slower than the changes
          // come would never show)
          // (a read of an earlier visit, cut off when another page was opened, never ends: it doesn't count)
          if (again && songsReading && songsReading.nav === navGen) {
            if (!songsReading.again) {
              songsReading.again = true;
              songsReading.againP = new Promise((res) => { songsReading.againRes = res; });
            }
            return songsReading.againP;
          }
          if (!again) { loading(); songsReading = null; }
          const drawn = ++songsDraw; const reading = again ? (songsReading = { again: false, nav: navGen, againP: null, againRes: null }) : null;
          const finishAgain = () => {
            const res = reading && reading.againRes;
            if (!res) return;
            if (state.view === 'tracks') Promise.resolve(render()).then(res, res);
            else res();
          };
          drawStale = () => drawn < songsShown || state.view !== 'tracks';
          // Pages from the node as the list scrolls; the filter is a library search on the node.
          const PAGE = 300;
          const findSongs = async (q) => { const g = state.libGen || 0; const r = await api('GET', `/library/search?${new URLSearchParams({ q, sources: 0, limit: 500 })}`); if (r) r._libGen = g; return r; };
          // (what the page on screen lists and has in its filter, when it is Songs drawn already)
          const listed = () => (redrawing('tracks') ? $$('#tracklist .track', main).length : 0);
          const typed = () => (redrawing('tracks') ? ($('#filter', main)?.value || '').trim() : '');
          const q0 = typed();
          // (the first `n` songs, a page at least, a thousand per answer, and whether more follow;
          // `from`: going on from what was read)
          const readSongs = async (n, from = { tracks: [], more: true, libGen: state.libGen || 0 }) => {
            const tracks = from.tracks; let more = from.more; let libGen = from.libGen ?? (state.libGen || 0);
            while (more && tracks.length < n && !drawStale()) {
              const limit = Math.min(1000, Math.max(PAGE, n - tracks.length));
              const g = state.libGen || 0;
              const r = await api('GET', `/library/tracks?limit=${limit}${tracks.length ? `&after=${tracks[tracks.length - 1].id}` : ''}`);
              if (!tracks.length) libGen = g;
              else libGen = Math.min(libGen, g);
              tracks.push(...r.tracks); more = r.tracks.length === limit;
            }
            return { tracks, more, libGen };
          };
          let first; let stats; let found;
          try {
            [first, stats, found] = await Promise.all([readSongs(q0 ? PAGE : Math.max(PAGE, listed())), api('GET', '/library/stats').catch(() => null), q0 ? findSongs(q0).catch(() => null) : null]);
            // (the list grew on the page while it was read: up to there too, so the new page is not shorter)
            for (let i = 0; i < 3 && !drawStale() && !typed() && first.more && listed() > first.tracks.length; i++) first = await readSongs(listed(), first);
          } catch (e) {
            // Drawn again in place and the read failed: the page stays as it is and says why (the
            // error page would take the list and its place); a change that waited is read a second later
            if (!reading || drawStale()) { if (reading && reading.againRes) reading.againRes(); throw e; }
            state.redrawFailed = true;
            toast(e.message, 'error');
            if (reading.again) setTimeout(finishAgain, 1000);
            return;
          } finally { if (reading && songsReading === reading) songsReading = null; }
          // (a newer draw is on the page, or another page: this answer is not put in; a change
          // that waited for this read is drawn by a read of its own)
          if (drawStale()) { if (reading && reading.again) setTimeout(finishAgain); else if (reading && reading.againRes) reading.againRes(); return; }
          songsShown = drawn;
          // (in place whenever Songs is on the page by now, also when an older read drew it meanwhile)
          const inPlace = redrawing('tracks');
          const oldFilter = inPlace ? $('#filter', main) : null; const place = inPlace ? keepPlace() : null;
          const nowTyped = oldFilter ? oldFilter.value.trim() : '';
          // (a count with no songs in the answer is nothing to list or play: the empty state)
          const total = first.tracks.length ? Math.max(stats ? stats.tracks : 0, first.tracks.length) : 0;
          main.innerHTML = pageHead('Songs', total, (total > 12 ? filterBox('Filter songs') : '') + (total ? `<button class="btn primary" id="shuffle">${icon('play')} Play all</button>` : '') + (total > 1 ? `<button class="btn" id="allshuffle" aria-label="Shuffle" title="Shuffle">${icon('shuffle')}<span class="lbl"> Shuffle</span></button>` : '') + headAddMusic(total)) + (total ? '<section class="section" id="allsongs"><div class="tracks" data-list="all" id="tracklist"></div></section><p class="muted small" id="tracknote" hidden></p>' : emptyState('notes', 'No songs yet', ...noMusicYet('Songs')));
          const box = $('#tracklist');
          if (box) {
            const shown = []; lists.all = shown;
            let stop = () => {}; let run = 0;
            // Select, as every other list of songs has it (and a long press on a phone): the rows
            // loaded as the list scrolls, and a filter's matches, get their boxes while selecting
            // (Select on the title's line, which the filter's row leaves free on a phone: the list
            // stays straight under that row, the page head in the list's section for a long press)
            const songsSec = $('#allsongs', main); const picks = [];
            const ph = $('.page-head', main); songsSec.prepend(ph); $('h2', ph).insertAdjacentHTML('afterend', '<div class="section-head"></div>');
            const reset = () => { stop(); stop = () => {}; box.innerHTML = ''; shown.length = 0; picks.length = 0; };
            const append = (rows, libGen) => {
              box.insertAdjacentHTML('beforeend', trackRows(rows, { key: 'all', start: shown.length, bare: true, libGen })); shown.push(...rows);
              picks.push(...trackSelectItems(rows));
              if ($('[data-selstart]', songsSec)) songsSec.dispatchEvent(new Event('sel-rows')); else enableSelect(songsSec, picks);
            };
            const browse = () => {
              reset(); append(first.tracks, first.libGen); $('#tracknote').hidden = true;
              if (first.more) {
                const mine = run;
                stop = growList(box, async () => {
                  const lg = state.libGen || 0;
                  const r = await api('GET', `/library/tracks?limit=${PAGE}&after=${shown[shown.length - 1].id}`);
                  if (state.view !== 'tracks' || mine !== run) return false;
                  append(r.tracks, lg); return r.tracks.length === PAGE;
                });
              }
            };
            const f = $('#filter'); let timer = null;
            const matched = (r) => {
              reset(); append(r.tracks, r._libGen);
              const note = $('#tracknote'); note.hidden = r.tracks.length < 500; note.textContent = 'The first 500 matches: type more to narrow them down.';
              const c = $('.page-head .count'); if (c) c.dataset.filtered = `${r.tracks.length}${r.tracks.length === 500 ? '+' : ''} shown`;
            };
            // (drawn again with a filter typed: its text, and its matches as read with the page)
            // (the box emptied while they were read: the whole list, not the old matches)
            const refound = !!(f && found && nowTyped);
            if (f && oldFilter && oldFilter.value) f.value = oldFilter.value;
            if (refound) matched(found); else browse();
            if (f) {
              const none = filterNone(box, 'song');
              if (refound && nowTyped === q0) none(q0, found.tracks.length);
              // (the matches could not be read again, or the box says something else by now: the
              // filter asks for what it says, and says so if that fails)
              if (nowTyped !== (refound ? q0 : '')) setTimeout(() => { if (f.isConnected) f.oninput(); });
              // Each keystroke empties the no-match line and outdates the search in flight, so only the
              // answer for the text in the box can say "No song matches".
              f.oninput = () => {
                clearTimeout(timer); const mine = ++run; none('', 1);
                timer = setTimeout(async () => {
                  const q = f.value.trim(); const c = $('.page-head .count');
                  if (!q) { browse(); none('', 0); if (c) c.dataset.filtered = ''; return; }
                  const r = await findSongs(q).catch((e) => { toast(e.message, 'error'); return null; });
                  if (!r && mine === run) none('', 1);
                  // (the page drawn again meanwhile: this filter box is the old page's)
                  if (!r || mine !== run || state.view !== 'tracks' || !f.isConnected) return;
                  matched(r); none(q, r.tracks.length);
                }, 200);
              };
              clearOnEsc(f);
            }
            // Play all and Shuffle (from two songs, as Bookmarks and a genre have it): what is shown when
            // filtered, else every track (fetched on the press), in order or shuffled.
            // (one load at a time for both, also across the page drawn again in place while it runs: the
            // new buttons are drawn pressed then)
            const sh = $('#shuffle'); const ash = $('#allshuffle');
            const allBtns = () => [$('#shuffle'), $('#allshuffle')].filter(Boolean);
            if (state.playAllLoading) allBtns().forEach((b) => { b.disabled = true; });
            const playAll = (shuffle) => async () => {
              if (state.playAllLoading) return;
              const gen = navGen;
              if ((f && f.value.trim()) || shown.length >= total) return playTracks(shown, true, 'end', { shuffle, gen });
              const zid = state.zone;
              if (zid !== BROWSER && !needZone(zid, { play: true, gen })) return;
              // (the pressed button is disabled while they load, which drops its focus to the page: it
              // gets it back when they have loaded, its copy if the page was drawn again meanwhile, unless
              // the focus has gone somewhere else by then, or was let go: a click on the page, Escape in
              // the filter; a finger that only scrolls the list ends in no click and lets nothing go)
              const pressed = shuffle ? 'allshuffle' : 'shuffle'; const had = document.activeElement?.id === pressed;
              let moved = false; const away = (e) => { if (!e.target?.closest?.('#shuffle, #allshuffle')) moved = true; };
              document.addEventListener('click', away, true); document.addEventListener('focusin', away, true);
              // (the message stays while a big library loads, and goes when the songs play; a quick load
              // shows none, as Which song is this?'s lookup)
              // It counts up as each thousand comes (unless another message replaced it), and gives up
              // after 30 s without an answer: Play all or Shuffle can be pressed again
              let loading = `Loading ${countOf(total, 'songs')}…`; const mine = allBtns(); mine.forEach((b) => { b.disabled = true; }); state.playAllLoading = true;
              const slow = setTimeout(() => toast(loading, 'wait'), 400);
              const onPage = (n) => { const t = toastBox; const was = loading; loading = `Loading ${countOf(total, 'songs')}… ${fmtCount(n)} so far`; if (t.classList.contains('show') && t.textContent === was) toast(loading, 'wait'); };
              // (on the zone pressed: a switch of zone while they load can't send them to the other one; the
              // load itself runs outside the zone's turn, a big library can take longer than a turn's 60 s.
              // An album played or a song added on that zone while they load is the last word: the songs
              // then start nothing; before, they replaced that queue)
              const ask = askQueue(zid);
              const libGen = state.libGen || 0;
              try { const ts = await pageAll('/library/tracks', (t) => t.id, (r) => r.tracks, { onPage, wait: 30000 }); await zoneOp(zid, (turn) => (lastAsked(zid, ask) ? playTracks(ts, true, 'end', { shuffle, turn, ask, gen, libGen }) : false), undefined, ask); } catch (e) { toast(e.message, 'error'); }
              clearTimeout(slow); toastDone(loading); state.playAllLoading = false; mine.forEach((b) => { b.disabled = false; });
              if (state.drawnPage === 'tracks') allBtns().forEach((b) => { b.disabled = false; });
              document.removeEventListener('click', away, true); document.removeEventListener('focusin', away, true);
              const a = document.activeElement;
              if (had && !moved && state.view === 'tracks' && state.drawnPage === 'tracks' && (!a || a === document.body)) $(`#${pressed}`)?.focus({ preventScroll: true });
            };
            if (sh) sh.onclick = playAll(false);
            if (ash) ash.onclick = playAll(true);
          }
          state.drawnPage = 'tracks';
          if (place) {
            place(); if (state.placeHold) state.placeHold();
            const f = $('#filter', main);
            if (oldFilter && f && f.value && document.activeElement === f) { try { f.setSelectionRange(oldFilter.selectionStart, oldFilter.selectionEnd, oldFilter.selectionDirection || 'none'); } catch { /* no caret */ } }
          }
          if (reading && reading.again) setTimeout(finishAgain);
          break;
        }
        case 'search': {
          const a = state.viewArg || {};
          // Search with no words while a search still runs (Back, or the Search tab with an empty box):
          // no progress line and no combobox over results; that search's end changes nothing here
          if (!a.q) {
            $('#sprog').hidden = true; searchKeys.reset();
            search.setAttribute('aria-expanded', 'false'); search.removeAttribute('aria-controls');
            const hint = phoneMode()
              ? 'Type in the box above: your music services at once. Paste a link to open it.'
              : 'Type in the box above: your library, your services and Pubky at once. Paste a link to open it.';
            if (phoneMode() && !offers('home')) {
              main.innerHTML = `<div id="srecent"></div>${emptyState('compass', 'Discover', hint)}`; recentPage();
              state.drawnPage = 'search';
              break;
            }
            if ((phoneMode() ? offers('sources') : (can('library') || can('owner_music'))) && !state.sources) readHomeSources('search');
            if (!state.discoverLayout) {
              const lays = await loadLayoutPrefs();
              if (state.view !== 'search' || (state.viewArg && state.viewArg.q)) return;
              state.discoverLayout = lays.discover; state.discoverSaved = lays.discover;
            }
            const lay = state.discoverLayout;
            const ordered = orderLayoutRows(discoverDefs(), lay.order || []);
            if (redrawing('search')) saveCityDraft(main);
            main.innerHTML = pageHead('Discover', null, `<button class="btn ghost sm" id="dedit" aria-pressed="${!!state.discoverEdit}">${icon('settings')} Edit Discover</button>`) + `<p class="muted small">${hint}</p><div id="srecent"></div><div id="sexplore"><div class="skeleton" style="height:180px"></div></div>`;
            state.drawnPage = 'search'; recentPage();
            const dedit = $('#dedit', main);
            dedit.onclick = () => { setLayoutFocus('search', 'editBtn', null, document.activeElement === dedit); state.discoverEdit = !state.discoverEdit; render(); };
            applyLayoutFocus(main, 'search', 'd', 'dedit', true);
            await renderDiscover($('#sexplore', main), api, ordered, lay, !!state.discoverEdit);
            break;
          }
          const scope = a.in || 'everywhere'; state.searchScope = scope;
          if (search.value.trim() !== a.q) search.value = a.q;
          const run = startSearch(a.q, scope, true);
          main.innerHTML = `${earlierHtml(a.q)}<div class="page-head shead"><h2>Results for “${esc(a.q)}”</h2></div><div class="sbar" id="sbar"><div class="scopechips" id="scopechips"></div></div><div id="sresults"></div><div id="sresults-said" class="sr-only" aria-live="polite"></div>`;
          search.setAttribute('aria-controls', 'sresults'); search.setAttribute('aria-expanded', 'true'); bindEarlier();
          searchChanged(run);
          break;
        }
        case 'dashboard': {
          // A castable now-playing screen (UX review, next tier): /now-playing?zone=<id>
          const zid = state.viewArg;
          if (zid && (zid === BROWSER || state.zones[zid])) selectZone(zid, false, false);
          // A way back for whoever opened it from a link (a TV in kiosk use simply doesn't tap it)
          main.innerHTML = '<a class="dash-home" href="/" id="dashhome">‹ Odeion</a><div class="dash" id="dash" aria-live="polite"></div>';
          $('#dashhome').onclick = (e) => { e.preventDefault(); setView('home'); };
          state.dashKey = null; drawDashboard();
          break;
        }
        case 'smart': {
          await renderSmartPage(api);
          break;
        }
        case 'smart-edit': {
          await renderSmartEdit(api);
          break;
        }
        case 'ideas': {
          await renderIdeasPage(main, api);
          break;
        }
