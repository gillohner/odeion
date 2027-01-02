  const SOURCE_RANK = ['library', 'tidal', 'qobuz', 'deezer', 'spotify', 'jamendo', 'archive', 'audius'];
  // Groups in the order people scan them: who, then what (UX review #4)
  const SEARCH_KINDS = [['artist', 'Artists'], ['album', 'Albums'], ['song', 'Songs'], ['playlist', 'Collections'], ['person', 'People'], ['post', 'Posts'], ['podcast', 'Podcasts'], ['concert', 'Concerts']];
  // Facets (TASK-pinakes-social-ux A2): chips under the scope chips, counted from the merged
  // results in hand; each facet keeps at most one value on, and the rows and tiles filter by them.
  const SEARCH_FACETS = [['kind', 'Kind'], ['service', 'Source'], ['quality', 'Quality'], ['decade', 'Years'], ['site', 'Site']];
  const QUALITY_WORDS = { hi_res: 'Hi-res', lossless: 'Lossless', lossy: 'Lossy' };
  // People and posts are Pubky's too: one Source chip for the three.
  // Normalize site names so node #tag hits ("tidal", "qobuz") and Pinakes/host hits ("TIDAL",
  // "listen.tidal.com") combine into one chip with proper casing.
  const siteFacet = (s) => {
    const raw = String(s || '').trim();
    if (!raw) return '';
    const k = srcSvc(raw);
    if (k === 'library' || /^(this ?phone|your ?library)$/i.test(raw)) return 'Your library';
    if (k === 'subsonic') return 'Your server';
    const named = siteName(raw);
    if (named && named !== raw) return named;
    return raw.includes('.') ? k : raw;
  };
  const facetValues = (h) => {
    const st = siteFacet(h.site);
    return { kind: h.kind ? [h.kind] : [], service: [...new Set((h.sources || []).map((x) => (x === 'people' || x === 'posts' ? 'pubky' : x)))], quality: h.quality ? [h.quality] : [], decade: h.year ? [`${Math.floor(h.year / 10) * 10}s`] : [], site: st ? [st] : [] };
  };
  const facetWord = (facet, v) => (facet === 'kind' ? (SEARCH_KINDS.find(([k]) => k === v) || [v, v])[1] : facet === 'service' ? (v === 'library' ? 'Your library' : v === 'pubky' ? 'Pubky' : srcName(v)) : facet === 'quality' ? QUALITY_WORDS[v] || v : facet === 'site' ? siteFacet(v) : v);
  const facetsOf = (byKind) => { const counts = Object.fromEntries(SEARCH_FACETS.map(([f]) => [f, new Map()])); for (const list of Object.values(byKind)) for (const h of list) { const fv = facetValues(h); for (const [f] of SEARCH_FACETS) for (const v of fv[f]) counts[f].set(v, (counts[f].get(v) || 0) + 1); } return counts; };
  const passesFacets = (h, on) => SEARCH_FACETS.every(([f]) => !on[f] || facetValues(h)[f].includes(on[f]));
  // A hit "matches" when every word of the query is in its title or subtitle
  const searchWords = (x) => String(x || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  const closeMatch = (h, q) => { const want = searchWords(q); const have = new Set(searchWords(`${h.title} ${h.subtitle || ''}`)); return want.length > 0 && want.every((w) => have.has(w) || [...have].some((x) => x.startsWith(w))); };
  const srcName = (src) => (src === 'library' ? 'Library' : src === 'pubky' ? 'Pubky' : SERVICE_NAMES[src] || (state.sources || []).find((x) => x.id === src)?.name || src);
  // One order for every list of services (STEWARD-UX-PLAYER-SOURCES §1): services switched on
  // and working first, in the owner's play order; then the rest. Your library always works.
  // Matched by prefix ("signed in · user", "ready · …"); "browser" plays in This browser with no set-up
  const HEALTHY_STATUS = /^(ready|previews|connected|signed in|ok|browser)\b/i;
  const srcHealthy = (x) => !!x && x.enabled !== false && (typeof x.healthy === 'boolean' ? x.healthy : HEALTHY_STATUS.test(String(x.status || '')));
  const loadSvcRank = async () => {
    if (!isOwner()) return null;
    if (state.svcRank && Date.now() - state.svcRank.at < 60000) return state.svcRank.failed ? null : state.svcRank;
    if (state.svcRankLoading) return state.svcRankLoading;
    const gen = state.svcRankGen || 0;
    const load = (async () => {
      try {
        const [srcs, po] = await Promise.all([api('GET', '/sources'), api('GET', '/play-order').catch(() => ({ order: [], services: [] }))]);
        if (gen === (state.svcRankGen || 0)) { state.sources = srcs; applySourcesOff(); } // (not over a source switched since)
        // The play order knows who can play right now; fall back to each service's status
        const connected = new Map((po.services || []).map((x) => [x.id, x.connected]));
        const ok = (x) => srcHealthy(x) && connected.get(x.id) !== false;
        const rank = { at: Date.now(), healthy: new Set(['library', ...srcs.filter(ok).map((x) => x.id)]), off: new Set(srcs.filter((x) => x.enabled === false).map((x) => x.id)), order: po.order || [] };
        // A change saved while this was loading wins: keep nothing from before it
        if (gen === (state.svcRankGen || 0)) state.svcRank = rank;
        return rank;
      } catch { if (gen === (state.svcRankGen || 0)) state.svcRank = { at: Date.now(), failed: true }; return null; } finally { if (state.svcRankLoading === load) state.svcRankLoading = null; }
    })();
    state.svcRankLoading = load;
    return load;
  };
  // A source row's service id: Pinakes names sites by slug or host ("youtube-music", "listen.tidal.com").
  // A host is a service's only when its main domain is that service's own (open.spotify.com,
  // artist.bandcamp.com, a server's *.plex.direct), or for Apple Music its own site under apple.com
  // (music.apple.com, not podcasts.apple.com); a lookalike (spotify-1.com, spotify.xyz,
  // tidal2.net) keeps its host. A name with a port and no dot is a server on your network: a
  // self-hosted service's name (jellyfin:8096, a Docker container) is that service, and a
  // Navidrome or Gonic server is the node's Subsonic source; any other (spotify:8080, tidal2:80)
  // keeps its name and port, so it isn't taken for the service. A name without a dot is the
  // service only when it is just the service's words ("youtube-music", "Apple Music"); one
  // with digits or other marks (tidal2, spotify-1) keeps its name, as one whose only dot is at
  // its end or after www. (spotify., www.tidal) does.
  const SELF_HOSTED = ['jellyfin', 'plex', 'subsonic', 'audiobookshelf'];
  const SUBSONIC_SERVERS = ['navidrome', 'gonic'];
  const SVC_DOMAINS = { 'spotify.com': 'spotify', 'tidal.com': 'tidal', 'qobuz.com': 'qobuz', 'deezer.com': 'deezer', 'bandcamp.com': 'bandcamp', 'soundcloud.com': 'soundcloud', 'youtube.com': 'youtube', 'youtu.be': 'youtube', 'jamendo.com': 'jamendo', 'audius.co': 'audius', 'archive.org': 'archive', 'plex.tv': 'plex', 'plex.direct': 'plex', 'spotify.link': 'spotify', 'musicbrainz.org': 'musicbrainz' };
  const srcSvc = (src) => {
    const v = String(src || '').toLowerCase(); if (v === 'library') return 'library';
    const lan = /^([a-z0-9-]+)\.?:(\d+)$/.exec(v); if (lan) return SELF_HOSTED.includes(lan[1]) ? lan[1] : SUBSONIC_SERVERS.includes(lan[1]) ? 'subsonic' : `${lan[1]}:${lan[2]}`;
    if (!v.includes('.')) return v.replace(/[\s_-]/g, '') === v.replace(/[^a-z]/g, '') ? serviceKey(v) : v;
    // (a dot only at the end or after www. is no domain: spotify., www.tidal keep their names; a
    // server's name with that dot is that server, jellyfin. as jellyfin.:8096, navidrome. and gonic.
    // the node's Subsonic source as navidrome.:4533; one after www. isn't: www.jellyfin as www.tidal)
    const bare = v.replace(/:\d+$/, '').replace(/\.$/, ''), host = bare.replace(/^www\./, '');
    if (!host.includes('.')) return host !== bare ? v : SELF_HOSTED.includes(host) ? host : SUBSONIC_SERVERS.includes(host) ? 'subsonic' : v;
    const main = host.split('.').slice(-2).join('.');
    if (host === 'music.apple.com' || host.endsWith('.music.apple.com')) return 'applemusic';
    return Object.prototype.hasOwnProperty.call(SVC_DOMAINS, main) ? SVC_DOMAINS[main] : host;
  };
  // The service of an http(s) address, from its host (srcSvc); a bare host name without a dot or a port
  // (http://tidal/x, http://library/x) is a machine on the network, not the service or your library,
  // unless it is a self-hosted server's name (http://jellyfin/x)
  const urlSvc = (u) => {
    let h; try { h = new URL(u).host; } catch { return null; }
    return h.includes('.') || h.includes(':') || SELF_HOSTED.includes(h) || SUBSONIC_SERVERS.includes(h) ? srcSvc(h) : null;
  };
  // Sort anything that names a service (`svc(x)` gives its id): healthy first, then by play order
  const rankSvc = (list, svc = (x) => x, r = state.svcRank) => {
    if (!r || r.failed) return list;
    const pos = (id) => { const i = r.order.indexOf(id); return i < 0 ? 999 : i; };
    return list.map((x, k) => [x, k]).sort(([a, i], [b, j]) => (r.healthy.has(svc(a)) ? 0 : 1) - (r.healthy.has(svc(b)) ? 0 : 1) || pos(svc(a)) - pos(svc(b)) || i - j).map(([x]) => x);
  };
  // Merge hits across sources: one row per song (Pinakes group, ISRC, UPC, MBID), best source first.
  const mergeSearch = (run) => {
    const byKind = Object.fromEntries(SEARCH_KINDS.map(([k]) => [k, []]));
    const index = new Map();
    // (a merged row plays from its first source: in the app without a node, the one that is first in
    // Settings › Playback; the phone's own songs before both)
    const own = !phoneMode() ? SOURCE_RANK : ['library', ...(state.svcRank && !state.svcRank.failed && state.svcRank.order.length ? state.svcRank.order : ['tidal', 'qobuz', 'jamendo', 'audius', 'archive', 'subsonic', 'jellyfin', 'plex', 'podcasts', 'radio']).filter((x) => x !== 'library')];
    // (a source not named there comes after those that are, Pubky last: a merged row opens the page of
    // its first source, and an unlisted Qobuz used to come before your library)
    const at = (src) => { const i = own.indexOf(src); return src === 'pubky' ? 99 : i < 0 ? 98 : i; };
    const answers = Object.values(run.answers).filter((x) => x.status === 'ok').sort((x, y) => at(x.source) - at(y.source));
    for (const ans of answers) for (const h of ans.hits) {
      if (!byKind[h.kind]) continue;
      // Artists without a shared id: the same name is one row across services, and a service's
      // later namesakes (tribute acts, typos) are dropped: five identical "Queen" rows helped no
      // one (second review #13)
      const byName = h.kind === 'artist' && searchWords(h.title).join(' ');
      let found = (h.keys || []).map((k) => index.get(h.kind + '|' + k)).find(Boolean);
      if (!found && byName) {
        const same = index.get('artist-name|' + byName);
        if (same && same.sources.includes(ans.source)) continue;
        found = same;
      }
      // (the row is its first source's; a picture that one hasn't comes from the next)
      if (found) { if (!found.image && h.image) found.image = h.image; if (h.feed_url && !found.feed_url) found.feed_url = h.feed_url; if (h.tagged && !found.tagged) found.tagged = h.tagged; if (h.suggested && !found.suggested) found.suggested = h.suggested; if (h.exact) { found.exact = true; found.also = h.also; } if (!found.sources.includes(ans.source)) found.sources.push(ans.source); for (const k of h.keys || []) index.set(h.kind + '|' + k, found); continue; }
      const m = { ...h, sources: [ans.source] };
      // Your playlist's count as the Playlists page writes it ("1,200 songs", not "1200 songs")
      if (h.kind === 'playlist' && ans.source === 'library' && h.subtitle) m.subtitle = h.subtitle.replace(/^\d+(?= )/, (d) => fmtCount(Number(d)));
      byKind[h.kind].push(m);
      for (const k of h.keys || []) index.set(h.kind + '|' + k, m);
      if (byName) index.set('artist-name|' + byName, m);
    }
    for (const k of Object.keys(byKind)) {
      const list = byKind[k];
      if (list.some((h) => h.suggested && !h.tagged)) {
        byKind[k] = [...list.filter((h) => !(h.suggested && !h.tagged)), ...list.filter((h) => h.suggested && !h.tagged)];
      }
    }
    return byKind;
  };
  // Where the row and its focused button are before a redraw (taken before the phone's Filters button
  // comes or goes beside the row and changes its width)
  const scopeRowBefore = (chips) => {
    const focused = document.activeElement;
    const rowBefore = chips.getBoundingClientRect(), focusBefore = focused.parentElement === chips && focused.getBoundingClientRect();
    return { scrollLeft: chips.scrollLeft, focused, focusWasVisible: focusBefore && focusBefore.left >= Math.max(0, rowBefore.left) && focusBefore.right <= Math.min(innerWidth, rowBefore.right) };
  };
  const renderSearchScopes = (chips, run, before = scopeRowBefore(chips)) => {
    const scope = run.scope;
    // One choice, like the result filters: a named group whose chosen button is pressed
    chips.setAttribute('role', 'group'); chips.setAttribute('aria-label', 'Search in');
    const { scrollLeft, focused, focusWasVisible } = before;
    const services = searchServices();
    const scopes = new Map([['everywhere', 'Everywhere'], ...(offers('library') ? [['library', 'Library']] : []), ...(offers('pubky') ? [['pubky', 'Pubky']] : []), ...services.map((x) => [x.id, x.name])]);
    // A listener does not read the owner's /sources. A requested service uses its public name,
    // even for tag searches (whose replies come from Library/Pubky). Keep it available after
    // choosing another source, but never reintroduce a service explicitly switched off. Library
    // and Pubky are there only where offered, or where the search went (the app with no node
    // offers neither; it searches its own songs as Library once it has some). The app with no node
    // knows what it searches: a service it doesn't (a link's in=youtube) is there only where the
    // search went (one in its sources, signed out, keeps its chip and "Nothing on …").
    for (const saved of searchRuns.values()) {
      const id = saved.scope;
      const named = !phoneMode() && id !== 'musicbrainz' && !['library', 'pubky'].includes(id) && Object.prototype.hasOwnProperty.call(SERVICE_NAMES, id);
      if (!scopes.has(id) && (named || saved.sources.includes(id)) && !(state.sources || []).some((x) => x.id === id && x.enabled === false)) scopes.set(id, srcName(id));
    }
    const stat = (src) => { const ans = run.answers[src]; if (ans) return ans.status === 'ok' ? `<span class="cnt">${ans.hits.length}</span>` : `<span class="bad" role="img" aria-label="couldn’t search" title="${esc(ans.error || '')}">!</span>`; return run.sources.includes(src) && run.pending ? '<span class="spin"></span>' : ''; };
    const buttons = new Map($$('[data-scope-in]', chips).map((b) => [b.dataset.scopeIn, b]));
    const ordered = [];
    for (const [id, name] of scopes) {
      const b = buttons.get(id) || document.createElement('button');
      b.type = 'button'; b.className = `chip scope ${scope === id ? 'on' : ''}`; b.dataset.scopeIn = id;
      b.setAttribute('aria-pressed', String(scope === id));
      const html = `${['everywhere', 'library', 'pubky'].includes(id) ? '' : svcBadge(id)}${esc(name)} ${scope === 'everywhere' || scope === id ? stat(id === 'everywhere' ? '' : id) : ''}`;
      if (b.innerHTML !== html) b.innerHTML = html;
      ordered.push(b); buttons.delete(id);
      b.onclick = () => {
        const focused = document.activeElement === b;
        state.searchScope = id; startSearch(run.q, id); setView('search', { q: run.q, in: id }, 'replace');
        if (focused && document.activeElement === document.body) $$('#scopechips [data-scope-in]').find((x) => x.dataset.scopeIn === id)?.focus({ preventScroll: true });
      };
    }
    buttons.forEach((b) => b.remove());
    // Keep the focused button attached, arranging its siblings around it when discovery changes
    // their order. Moving that button itself would lose focus and a held Space key's activation.
    let next = null;
    for (const b of ordered.reverse()) {
      if (b !== focused && (b.parentElement !== chips || b.nextElementSibling !== next)) chips.insertBefore(b, next);
      next = b;
    }
    // Inserting earlier choices can make scroll snapping follow the old snap target.
    // A person who already moved the row keeps their position instead.
    if (chips.dataset.manuallyMoved) chips.scrollLeft = scrollLeft;
    if (!chips.dataset.revealBound) {
      chips.dataset.revealBound = '1';
      // Source discovery may insert choices before the selected one. Reveal it again only if
      // the person has not started moving through this row themselves.
      for (const event of ['pointerdown', 'touchstart', 'wheel', 'keydown', 'focusin']) chips.addEventListener(event, () => {
        chips.dataset.manuallyMoved = '1';
        if (event === 'focusin') delete chips.dataset.focusScrolled;
        else if (event !== 'keydown') chips.dataset.focusScrolled = '1';
      }, { passive: true });
    }
    const selected = $$('[data-scope-in]', chips).find((b) => b.dataset.scopeIn === scope);
    // Discovery and counts can move a visible focused button. Keep it visible, but leave a
    // deliberate scroll away intact. Otherwise reveal the selection until the person takes over.
    const reveal = focusWasVisible && !chips.dataset.focusScrolled && focused.parentElement === chips ? focused : !chips.dataset.manuallyMoved ? selected : null;
    if (reveal) {
      const row = chips.getBoundingClientRect(), button = reveal.getBoundingClientRect();
      const padding = getComputedStyle(chips);
      if (button.left < row.left + parseFloat(padding.paddingLeft) || button.right > row.right - parseFloat(padding.paddingRight)) chips.scrollLeft += (button.left + button.right - row.left - row.right) / 2;
    }
  };
  const sourceItemKey = (it) => (it && it.source_item && it.sources && it.sources[0] ? `si:${it.sources[0]}:${it.source_item}` : '');
  const searchItemIds = (it, extra = '') => {
    const ids = it ? [it.track_id != null ? `t:${it.track_id}` : '', it.id && it.id !== 'u-' ? it.id : '', sourceItemKey(it), it.page, it.uri, ...(it.keys || [])].filter(Boolean) : [];
    if (extra) ids.push(extra);
    return { ids: [...new Set(ids)], title: (it && it.title) || '' };
  };
  const SROW_CTRLS = ['[data-ssong]', '[data-salbum]', '[data-sver]', '[data-splay]', '[data-sfav]', '[data-snext]', '[data-sadd]', '[data-smore]', '[data-cmore]', '.selbox input'];
  const captureSearchFocus = (box, prev) => {
    const content = $('#scontent', box); const af = document.activeElement;
    if (!content || !af || !content.contains(af)) return null;
    if (af.matches('.section-head h3')) {
      const sec = af.closest('#stop, #stags, [data-skind]');
      return sec ? { kind: 'secHead', id: sec.id || '', skind: sec.dataset.skind || '' } : null;
    }
    if (af.matches('[data-sretry]')) return { kind: 'retry', src: af.dataset.sretry || '' };
    if (af.matches('[data-scontact]')) return { kind: 'contact' };
    if (af.matches('[data-stag]')) return { kind: 'stag', label: af.dataset.stag };
    if (af.matches('[data-facet]')) return { kind: 'facet', key: af.dataset.facet };
    if (af.matches('#sclearfacets')) return { kind: 'clearFacets' };
    if (af.matches('[data-sopen="top"]')) return { kind: 'topOpen', match: searchItemIds(prev && prev.top) };
    if (af.matches('[data-splaytop]')) return { kind: 'topPlay', match: searchItemIds(prev && prev.top) };
    if (af.matches('[data-sallsongs]')) return { kind: 'allSongs' };
    if (af.matches('[data-selstart]')) return { kind: 'selstart' };
    if (af.matches('[data-sother]')) {
      const [skind, n] = af.dataset.sother.split(':'); const h = prev && prev.byKind && prev.byKind[skind]?.[Number(n)];
      return { kind: 'other', skind, match: searchItemIds(h), idx: Number(n) };
    }
    const tile = af.closest('.tile[data-tile]');
    if (tile) {
      const skind = tile.closest('[data-skind]')?.dataset.skind || ''; const idx = Number(tile.dataset.tile);
      const it = prev && prev.shown && prev.shown[skind]?.[idx];
      return { kind: 'tile', skind, match: searchItemIds(it), idx, play: af.matches('[data-tileplay]') };
    }
    const row = af.closest('.srow[data-srow]');
    if (row) {
      const idx = Number(row.dataset.srow); const it = prev && prev.songs?.[idx];
      const ctrl = af === row ? { self: true }
        : af.matches('[data-artist-credit]') ? { artist: af.dataset.artistCredit || '' }
        : { sel: SROW_CTRLS.find((s) => af.matches(s)) || null };
      return { kind: 'srow', match: searchItemIds(it, row.dataset.np || ''), idx, ctrl };
    }
    return null;
  };
  const restoreSearchFocus = (saved, box, cur, run) => {
    if (!saved) return;
    if (saved.kind === 'retry' || saved.kind === 'contact') {
      if (document.activeElement && document.activeElement.isConnected && box.contains(document.activeElement)) return;
      const again = saved.kind === 'contact' ? $('[data-scontact]', box) : $$('[data-sretry]', box).find((b) => (b.dataset.sretry || '') === saved.src);
      (again || search).focus({ preventScroll: true });
      return;
    }
    // Clicking "See all N songs" removes the button and moves focus onto row 6 in its own handler.
    if (saved.kind === 'allSongs' && run.allSongs && !$('[data-sallsongs]', box)) return;
    if (!lostFocus()) return;
    const avail = (el) => !!el && el.getClientRects().length > 0 && !el.disabled;
    const focusableIn = (root) => root && $$('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])', root).find((el) => el.getClientRects().length);
    const secHead = (sel) => $(`${sel} .section-head h3`, box);
    // (`same`: only the item itself, not the one in its place)
    const byKey = (list, match, idx, same = false) => {
      if (!list || !list.length) return -1;
      if (match && match.ids.length) {
        const k = list.findIndex((it) => { const curIds = searchItemIds(it).ids; return match.ids.some((id) => curIds.includes(id)); });
        if (k >= 0) return k;
      }
      if (same) return -1;
      if (match && match.title) {
        const k = list.findIndex((it) => it && it.title === match.title);
        if (k >= 0) return k;
      }
      return Math.min(Math.max(idx, 0), list.length - 1);
    };
    let to = null; let head = null;
    if (saved.kind === 'secHead') {
      head = secHead(saved.id ? `#${CSS.escape(saved.id)}` : `[data-skind="${CSS.escape(saved.skind)}"]`);
    } else if (saved.kind === 'stag') {
      to = $$('[data-stag]', box).filter(avail).find((b) => b.dataset.stag === saved.label) || $$('#stags [data-stag]', box).find(avail);
      if (!to) head = secHead('#stags');
    } else if (saved.kind === 'facet') {
      to = $$('[data-facet]', box).filter(avail).find((b) => b.dataset.facet === saved.key) || $$('.facets [data-facet]', box).find(avail);
    } else if (saved.kind === 'clearFacets') {
      to = avail($('#sclearfacets', box)) ? $('#sclearfacets', box)
        : $$('[data-facet]', box).find(avail)
          || (avail($('#sbar > [data-sfilters]')) ? $('#sbar > [data-sfilters]') : null);
    } else if (saved.kind === 'topOpen') {
      if (cur.top && byKey([cur.top], saved.match, 0, true) === 0) to = $('[data-sopen="top"]', box);
      if (!avail(to)) { to = null; head = secHead('#stop'); }
    } else if (saved.kind === 'topPlay') {
      // (never on to Play or the link of another item, here and in the tiles and rows: an Enter just then would play or open it)
      if (cur.top && byKey([cur.top], saved.match, 0, true) === 0) to = avail($('[data-splaytop]', box)) ? $('[data-splaytop]', box) : $('[data-sopen="top"]', box);
      if (!avail(to)) { to = null; head = secHead('#stop'); }
    } else if (saved.kind === 'allSongs') {
      to = $('[data-sallsongs]', box);
      if (!avail(to)) { to = null; head = secHead('[data-skind="song"]'); }
    } else if (saved.kind === 'selstart') {
      to = $('[data-skind="song"] [data-selstart]', box);
      if (!avail(to)) { to = null; head = secHead('[data-skind="song"]'); }
    } else if (saved.kind === 'other') {
      const list = (cur.byKind[saved.skind] || []).slice(0, 10); const k = byKey(list, saved.match, saved.idx, true);
      if (k >= 0) to = $(`[data-sother="${saved.skind}:${k}"]`, box);
      if (!avail(to)) { to = null; head = secHead(`[data-skind="${saved.skind}"]`); }
    } else if (saved.kind === 'tile') {
      const list = (cur.shown[saved.skind] || []).slice(0, 12); const k = byKey(list, saved.match, saved.idx, true);
      if (k >= 0) { const t = $(`[data-skind="${saved.skind}"] [data-tile="${k}"]`, box); if (t) to = (saved.play && avail($('[data-tileplay]', t)) && $('[data-tileplay]', t)) || (avail(t) ? t : focusableIn(t)); }
      if (!avail(to)) { to = null; head = secHead(`[data-skind="${saved.skind}"]`); }
    } else if (saved.kind === 'srow') {
      const list = cur.songs || []; const k = byKey(list, saved.match, saved.idx, true);
      const row = k >= 0 ? $(`[data-skind="song"] .srow[data-srow="${k}"]`, box) : null;
      if (row) {
        if (saved.ctrl.self) to = row;
        else if (saved.ctrl.artist != null) to = $$('[data-artist-credit]', row).find((a) => a.dataset.artistCredit === saved.ctrl.artist) || $('[data-artist-credit]', row);
        else if (saved.ctrl.sel) to = $(saved.ctrl.sel, row);
        if (!avail(to)) to = $$('[data-smore], [data-cmore]', row).find(avail) || focusableIn(row);
      } else {
        // (no longer among the songs shown: on to See all, or a ⋯. An Enter just then must not play another song)
        const mores = $$('[data-skind="song"] .srow :is([data-smore], [data-cmore])', box).filter(avail);
        to = (avail($('[data-sallsongs]', box)) && $('[data-sallsongs]', box)) || mores[Math.min(saved.idx, mores.length - 1)] || null;
        if (!avail(to)) { to = null; head = secHead('[data-skind="song"]'); }
      }
    }
    if (avail(to)) { if (to.matches(UNTAGGED)) keyable(to); to.focus({ preventScroll: true }); }
    else if (head && shown(head)) focusPage(head);
    else if (saved.kind === 'facet' || saved.kind === 'stag' || saved.kind === 'clearFacets') { const fb = focusableIn(box) || search; fb.focus({ preventScroll: true }); }
    else { const anyHead = $$('.section-head h3', box).find(shown); if (anyHead) focusPage(anyHead); else search.focus({ preventScroll: true }); }
  };
  const focusAfterFacet = (key) => {
    const chips = $$('#sresults [data-facet]').filter(shown);
    const again = (key && chips.find((x) => x.dataset.facet === key)) || chips[0];
    if (again) { again.focus({ preventScroll: true }); return; }
    const fb = $('#sbar > [data-sfilters]');
    if (fb && shown(fb)) fb.focus({ preventScroll: true });
    else if (keyedLast) search.focus({ preventScroll: true });
    else if (lostFocus()) focusPage($('.page-head h2', main));
  };
  // A song's row says one source, the one it plays from (its first); none for a page nothing plays from
  const rowBadge = (h) => { const k = knownSvc(srcSvc(h.sources[0])); return k && k !== 'pubky' ? `<span class="src-badges">${svcBadge(k)}</span>` : ''; };
  // How well an artist fits the search: 0 named exactly so ("Queen", before "Mahotella Queens"),
  // 1 the words match, 2 only came with the search. Albums and songs keep their sources' order
  // (an album by Queen needn't have the word in what its hit says)
  const matchRank = (h, q) => { const name = searchWords(h.title).join(' '); return h.exact || (name && name === searchWords(q).join(' ')) ? 0 : closeMatch(h, q) ? 1 : 2; };
  const matchesFirst = (byKind, q) => { byKind.artist = [0, 1, 2].flatMap((n) => byKind.artist.filter((h) => matchRank(h, q) === n)); return byKind; };
  const renderSearchBody = (run) => {
    if (!currentSearch(run)) return;
    const chips = $('#scopechips'); const box = $('#sresults'); if (!chips || !box) return;
    const sameRun = shownSearch === run;
    const savedFocus = sameRun ? captureSearchFocus(box, run.lastShown) : null;
    shownSearch = run;
    const scope = run.scope;
    if (!state.sources && (!state.sourcesLoading || state.sourcesLoading.gen !== (state.svcRankGen || 0))) {
      const load = { gen: state.svcRankGen || 0 }; state.sourcesLoading = load;
      // (a service switched meanwhile, or tried: this list is older, the search on screen asks again)
      loadSources().then(() => {
        if (state.sourcesLoading === load) state.sourcesLoading = null;
        renderSearchBody(displayedSearch());
      }).catch(() => { if (state.sourcesLoading === load) state.sourcesLoading = null; });
    }
    if (phoneMode() && (!state.svcRank || Date.now() - state.svcRank.at > 60000) && !state.svcRankLoading) loadSvcRank().then(() => { if (state.svcRank) renderSearchBody(displayedSearch()); }).catch(() => {});
    const allKinds = matchesFirst(mergeSearch(run), run.q);
    run.facets = run.facets || {};
    const facetCounts = facetsOf(allKinds);
    const byKind = Object.fromEntries(Object.entries(allKinds).map(([k, list]) => [k, list.filter((h) => passesFacets(h, run.facets))]));
    const facetChips = SEARCH_FACETS.map(([f, label]) => { const vals = [...facetCounts[f].entries()].sort((a, b) => b[1] - a[1]); if (vals.length < 2 && !run.facets[f]) return ''; return `<span class="facet" data-facet-group="${f}"><span class="muted small">${label}</span>${(f === 'kind' ? vals : vals.slice(0, 6)).map(([v, n]) => `<button class="chip sm ${run.facets[f] === v ? 'on' : ''}" data-facet="${f}:${esc(v)}" aria-pressed="${run.facets[f] === v}">${esc(facetWord(f, v))} <span class="muted">${n}</span></button>`).join('')}</span>`; }).filter(Boolean).join('');
    // On phones the facets fold behind Filters (the results come first; UX sweep 11-01, A9)
    const nOn = Object.values(run.facets).filter(Boolean).length;
    const facetRow = facetChips ? `<div class="chips facets" role="group" aria-label="Narrow the results">${facetChips}${nOn ? '<button class="chip sm ghost" data-facet="">Clear</button>' : ''}</div>` : '';
    // Their Filters button ends the source row (outside its "Search in" group), so the results
    // start right under the sources; the same button stays across redraws and keeps the focus
    const fold = facetRow && shellMode() === 'phone';
    const facetBar = fold ? `<div class="sfilters" id="sfacets"${run.filtersOpen ? '' : ' hidden'}>${facetRow}</div>` : facetRow;
    const rowBefore = scopeRowBefore(chips);
    let fbtn = $('#sbar > [data-sfilters]');
    // (a focused Filters leaving a phone hands the focus to the filters it opened, now with the results)
    const filtersFocused = !fold && fbtn && fbtn === document.activeElement;
    if (!fold) fbtn?.remove();
    else {
      if (!fbtn) { fbtn = document.createElement('button'); fbtn.type = 'button'; fbtn.className = 'chip sfilt'; fbtn.dataset.sfilters = ''; fbtn.setAttribute('aria-controls', 'sfacets'); chips.after(fbtn); }
      const label = `Filters${nOn ? ` · ${nOn}` : ''}`; if (fbtn.textContent !== label) fbtn.textContent = label;
      fbtn.setAttribute('aria-expanded', String(!!run.filtersOpen));
      fbtn.onclick = () => { run.filtersOpen = !run.filtersOpen; fbtn.setAttribute('aria-expanded', String(run.filtersOpen)); const p = $('#sfacets'); if (p) p.hidden = !run.filtersOpen; };
    }
    // (after Filters takes its place, so the chosen source is revealed in the row's final width)
    renderSearchScopes(chips, run, rowBefore);
    const problems = run.sources.filter((src) => (run.answers[src] && run.answers[src].status !== 'ok') || (!run.error && !run.answers[src] && run.slow.has(src)));
    const pendingAny = run.pending && (!run.sources.length || run.sources.some((src) => !run.answers[src]));
    // (Artists and Albums wait as a tile with its title lines, so the row keeps its height when they come)
    const skel = (n, tiles) => (tiles ? tileSkeleton(n, 'sk-grid') : `<div class="skeleton" style="height:${n * 54}px"></div>`);
    const sections = [];
    const counts = {}; for (const ans of Object.values(run.answers)) for (const [k, c] of ans.counts || []) counts[k] = Math.max(counts[k] || 0, c);
    // A Top result only when it really matches; a fuzzy hit is not promoted
    // (the Top result opens an item page: songs, albums and artists have one)
    // (and only one with a page to open: a copy left without one when its library song was removed)
    const exactHit = ['song', 'album', 'artist'].map((k) => byKind[k].find((x) => x.exact && x.id != null)).find(Boolean);
    // (your library's artist first, among those that fit the search equally well)
    const bestArtists = byKind.artist.length ? byKind.artist.filter((x) => matchRank(x, run.q) === matchRank(byKind.artist[0], run.q)) : [];
    const top = exactHit || [bestArtists.find((x) => x.sources.includes('library')), byKind.song.find((x) => x.sources.includes('library')), byKind.artist[0], byKind.album[0], byKind.song[0]].find((x) => x && x.id != null && closeMatch(x, run.q));
    const anyHits = SEARCH_KINDS.some(([k]) => byKind[k].length);
    const tg = run.tags;
    if (tg && ((tg.mine || []).length || (tg.others || []).length)) {
      const mineBy = new Map();
      for (const t of (tg.mine || [])) {
        const l = cleanTag(t && t.label);
        if (!l) continue;
        const prev = mineBy.get(l);
        mineBy.set(l, prev ? { label: l, count: Math.max(prev.count || 0, t.count || 0) } : { label: l, count: t.count });
      }
      const mineTags = [...mineBy.values()];
      const otherSeen = new Set();
      const otherTags = [];
      for (const raw of (tg.others || [])) {
        const l = cleanTag(raw);
        if (l && !mineBy.has(l) && !otherSeen.has(l)) { otherSeen.add(l); otherTags.push(l); }
      }
      if (mineTags.length || otherTags.length) {
        sections.push(`<section class="section fadein" id="stags"><div class="section-head"><h3>Tags</h3><span class="muted small">on Pubky</span></div><div class="chips">${mineTags.map((t) => tagChip(t.label, { own: true, count: t.count, attrs: `data-stag="${esc(t.label)}"`, title: `Your tag · ${countOf(t.count, 'items')}` })).join('')}${otherTags.map((l) => tagChip(l, { attrs: `data-stag="${esc(l)}"` })).join('')}</div></section>`);
      }
    }
    // (an exact copy left without a page is listed below, so this would be untrue)
    if (!top && anyHits && !run.q.includes('#') && !['song', 'album', 'artist'].some((k) => byKind[k].some((x) => x.exact))) sections.push('<p class="muted small" id="snomatch">No exact match. The closest results are below.</p>');
    // Under the Kind filter on Artists (Albums) that row is the answer: its tiles open and play as
    // the Top result would, so the Top result isn't drawn over it (it was the one found drawn twice);
    // it leads the row instead. Under Songs the Top result stays, as before.
    const topInRow = top && (top.kind === 'artist' || top.kind === 'album') && run.facets.kind === top.kind;
    // That row's first tile, once drawn, stays first while the filter stays on: a late source's
    // better match (a new Top result) comes second, right next to it (not where its source's rank
    // would put it, maybe past the row's 12 tiles), instead of pushing the tile under the pointer
    // aside. The filter pressed again starts from the Top result. (The same one across redraws: a
    // later merge can rebuild it under another source's keys, so it is followed by every key and id
    // it had, an artist also by name; a library album often has no key. Hidden for a while by the
    // Source filter, it is still the one that comes back first. A name with no a-z or 0-9 once
    // accents come off (Кино, Ø, "!!!") is empty here, no name to follow it by: it would match every
    // other such artist.)
    const rowKind = run.facets.kind === 'artist' || run.facets.kind === 'album' ? run.facets.kind : null;
    if (!rowKind || (run.rowLead && run.rowLead.kind !== rowKind)) run.rowLead = null;
    let rowLead = null;
    if (rowKind) {
      const was = run.rowLead;
      const same = (x) => !!was && ((x.keys || []).some((k) => was.keys.has(k)) || (sourceItemKey(x) && was.ids.has(sourceItemKey(x))) || (x.id != null && x.id !== 'u-' && was.ids.has(x.id)) || (rowKind === 'artist' && !!was.name && searchWords(x.title).join(' ') === was.name));
      const held = byKind[rowKind].find(same);
      rowLead = held || (topInRow ? top : byKind[rowKind][0]) || null;
      if (rowLead && (held || !allKinds[rowKind].some(same))) {
        const nextIds = [...(held ? was.ids : []), ...(rowLead.id != null && rowLead.id !== 'u-' ? [rowLead.id] : []), ...(sourceItemKey(rowLead) ? [sourceItemKey(rowLead)] : [])];
        run.rowLead = { kind: rowKind, keys: new Set([...(held ? was.keys : []), ...(rowLead.keys || [])]), ids: new Set(nextIds), name: searchWords(rowLead.title).join(' ') };
      }
    }
    // Its cover is drawn as the tiles' are (never an empty square): the picture over its initials
    if (top && !topInRow) sections.push(`<section class="section fadein" id="stop"><div class="section-head"><h3>Top result</h3></div><div class="card toprow">${mosaic([top.image], top.title, top.kind === 'artist' ? 'round' : '')}<div class="grow"><div class="name big"><a class="lnk" data-sopen="top"${sourceItemOf(top) ? ' tabindex="0" role="button"' : hrefAttr(pathFor('item', { kind: top.kind, id: top.id }))}>${esc(top.title)}</a></div><div class="sub">${esc([{ song: 'Song', album: 'Album', artist: 'Artist', playlist: 'Collection', podcast: 'Podcast', concert: 'Concert' }[top.kind], top.kind === 'artist' ? '' : top.subtitle].filter(Boolean).join(' · '))}</div>${top.also && top.also.length ? `<div class="sub" id="stopalso">Also on ${esc(top.also.join(' · '))}</div>` : ''}</div><button class="btn primary" data-splaytop>${icon('play')} Play</button></div></section>`);
    const songCap = run.allSongs ? Infinity : 6;
    // An Artists or Albums row whose one cover is the Top result only drew it a second time (on a
    // phone a row half the screen tall above the songs): it is left out as a row with nothing found
    // is (its place kept while sources still answer). Not when Pubky has more of them to say ("1 of
    // 5"), and not Songs: a song's row has its ⋯ and Select, which the Top result hasn't. Nor when
    // the Kind filter is on that kind: "Artists 1" pressed lists that artist, as "Songs 1" its song.
    const shown = Object.fromEntries(SEARCH_KINDS.map(([k]) => [k, (k === 'artist' || k === 'album') && top && byKind[k].length === 1 && byKind[k][0] === top && !(counts[k] > 1) && run.facets.kind !== k ? [] : rowLead && k === rowKind ? [rowLead, ...(topInRow && top !== rowLead ? [top] : []), ...byKind[k].filter((x) => x !== rowLead && x !== top)] : byKind[k]]));
    for (const [kind, label] of SEARCH_KINDS) {
      const items = shown[kind];
      if (!items.length && (!pendingAny || (run.facets.kind && run.facets.kind !== kind))) continue;
      const morePubky = items.length && counts[kind] > byKind[kind].length;
      const head = `<div class="section-head"><h3>${label}</h3><span class="muted small"${morePubky ? ' data-long' : ''}>${items.length ? items.length : ''}${morePubky ? ' · more on Pubky' : ''}</span></div>`;
      let body;
      if (!items.length) body = skel(kind === 'song' ? 4 : 1, kind === 'album' || kind === 'artist');
      else if (kind === 'song') body = songRows(items.slice(0, songCap).map((h) => ({ ...h, artist: h.subtitle, id: h.id })), { showAlbum: true, numbers: 'index', extra: (t) => `${t.tagged || t.suggested ? `<span class="muted small tagged-by">tagged ${esc(t.tagged || t.suggested)}</span>` : ''}${rowBadge(t)}` });
      else if (kind === 'album' || kind === 'artist') body = itemTileGrid(items.slice(0, 12).map((h) => ({ ...h, year: h.year || h.subtitle })), kind);
      // People open their page; podcasts and your playlists open here; posts and the rest open on their site
      else body = `<div class="list">${items.slice(0, 10).map((h, k) => { const own = kind === 'playlist' && h.sources.includes('library'); const shared = kind === 'playlist' && !own && !!sharedOf(h); const pod = kind === 'podcast' && !podOff() && (h.sources.includes('podcasts') || !!h.feed_url || String(h.id || '').startsWith('feed:')); const inApp = kind === 'person' || own || shared || pod; const lead = kind === 'person' ? (h.image ? `<span class="thumbwrap"><span class="thumb round mono" aria-hidden="true" style="background:hsl(${hue(h.id || h.title || 'P')} 35% 30%)">${esc(initials(h.title || 'P'))}</span><img class="thumb round" src="${esc(imgSrc(h.image))}" alt="" loading="lazy" data-err="remove"></span>` : `<div class="avatar">${esc(initials(h.title || 'P'))}</div>`) : own || shared ? icon('playlist') : svcBadge(h.sources[0]); return `<div class="list-row clickable" data-sother="${kind}:${k}" tabindex="0" role="${inApp ? 'button' : 'link'}">${lead}<div class="grow"><div class="name">${esc(h.title)}</div><div class="sub">${esc(h.subtitle || '')}</div></div>${inApp ? icon('chevron', 'ic right') : (webUrl(h.page) ? icon('external') : '')}</div>`; }).join('')}</div>`;
      const more = kind === 'song' && items.length > songCap ? `<button class="btn ghost sm" data-sallsongs>See all ${fmtCount(items.length)} songs</button>` : '';
      sections.push(`<section class="section ${items.length ? 'fadein' : ''}" data-skind="${kind}">${head}${body}${more}</section>`);
    }
    const short = (e, src) => { const m = humanError(String(e || ''), `/sources/${src}`).replace(/^[a-z]+: /, '').split(/(?<=\.)\s/)[0]; return m.length > 110 ? m.slice(0, 107) + '…' : m; };
    // One line per source: its reason when it gave one ("Spotify needs a Premium plan for this ·
    // Sources"), else that it didn't answer; Try again only where trying again can help. It is the
    // same small button as the whole search's, so a keyboard reaches it, and on a phone a full 44 px
    // target (.again; the whole search's is a .retry notice's), as every other Try again is. Its words
    // then end where the button begins ("TIDAL took too long to answer", not "…; try again Try again")
    // A source waiting for the node's contact (Pubky: the node says "the upstream contact (Settings)")
    // says so in plain words, and the node's owner gets one press to the field
    const needsContact = (err) => /upstream contact/i.test(err || '');
    const contactWords = (err) => err.replace(/(?:the )?(?:node's )?upstream contact(?: \(Settings\))?/i, isOwner() ? 'your email or website' : 'an email or website from the node’s owner');
    const notes = problems.length ? `<div class="snotes">${problems.map((src) => { const err = run.answers[src] && run.answers[src].error; const again = !err || /answered 5\d\d|timed? ?out|time-?out|took too long|reach|network|busy|later|didn.t answer|isn.t answering|sending request|refused|dns|connect(ion)? (error|reset|closed)/i.test(err); const told = (!err ? '' : needsContact(err) ? contactWords(err) : short(err, src)).replace(/[.\s·]+$/, ''); const said = again && !needsContact(err) ? told.replace(/[;,]\s*try again(?: later)?$/i, '') : told; const why = said && !said.toLowerCase().includes(srcName(src).toLowerCase()) ? `${srcName(src)}: ${said}` : said; return `<span class="snote" title="${esc(err ? (needsContact(err) ? contactWords(err) : err) : 'still waiting')}"><span class="snote-main">${svcBadge(src)}<span class="snote-text">${why ? esc(why) : `${esc(srcName(src))} didn’t answer`}</span></span>${needsContact(err) ? (isOwner() ? ' <button class="btn sm lineact" type="button" data-scontact>Add it</button>' : '') : again ? ` <button class="btn sm again" type="button" data-sretry="${src}">Try again</button>` : ''}</span>`; }).join('')}</div>` : '';
    const nothing = !pendingAny && !SEARCH_KINDS.some(([k]) => byKind[k].length);
    const anyUnfiltered = SEARCH_KINDS.some(([k]) => allKinds[k].length);
    const nothingAtAll = nothing && !(tg && ((tg.mine || []).length || (tg.others || []).length));
    // Keep Try again attached while late tags/sources redraw the results. Replacing it and restoring
    // focus loses the browser's native Space activation between keydown and keyup.
    let content = $('#scontent', box);
    if (!content) { box.innerHTML = '<div id="scontent"></div>'; content = $('#scontent', box); }
    const oldTp = $('[data-splaytop]', content);
    const prevTopIds = run.lastShown && run.lastShown.top && top && run.lastShown.top.kind === top.kind ? searchItemIds(run.lastShown.top).ids : [];
    const sameTop = sameRun && !!top && !topInRow && prevTopIds.length > 0 && searchItemIds(top).ids.some((id) => prevTopIds.includes(id));
    const keepTpAnchor = !!(sameTop && oldTp && state.startAnchor && state.startAnchor.el === oldTp);
    const keepTpSpin = !!(sameTop && oldTp && oldTp.classList.contains('starting') && state.starting && state.starting.anchor === oldTp);
    // "Search couldn't finish" comes after the filters too, as a source's line does, so a stream that
    // fails after the library answered doesn't push the filters down (kept across redraws, as Retry is)
    let failure = run.error ? $(':scope > #sfailure', content) : null;
    if (run.error && !failure) { const t = document.createElement('template'); t.innerHTML = '<div class="snotes" id="sfailure"><div class="notice retry" role="status"><div class="row"><span class="grow">Search couldn’t finish.</span><button class="btn sm" data-sretry>Try again</button></div></div></div>'; failure = t.content.firstElementChild; }
    const filterEmpty = nothing && !run.error && nOn > 0 && anyUnfiltered
      ? emptyState('search', 'Nothing matches these filters', 'Try clearing one or all filters above.', { id: 'sclearfacets', label: 'Clear filters' })
      : '';
    const rest = (nothingAtAll && !run.error
      ? (filterEmpty || emptyState('search', 'Nothing matched', scope === 'everywhere' ? (phoneMode() ? 'Not on your music services.' : 'Not in your library, your services or on Pubky.') : (!run.sources.includes(scope) && notSearchedHere(scope) ? `${srcName(scope)} isn’t searched here. Try Everywhere.` : `Nothing on ${srcName(scope)}. Try Everywhere.`)))
      : (filterEmpty ? `${filterEmpty}${sections.join('')}` : sections.join('')));
    // A phone's Artists and Albums rows scroll sideways: a late answer redraws them, and Back from a
    // cover's page draws them anew, so each keeps the cover it was swiped to (kept with the search;
    // a late source can put covers before it)
    const rowLeft = run.rowLeft || (run.rowLeft = {});
    $$('[data-skind] > .grid', content).forEach((g) => { if (g.pmIds && g.scrollWidth > g.clientWidth) rowLeft[g.parentElement.dataset.skind] = { left: g.scrollLeft, ids: g.pmIds }; });
    // The filters come first and a source's line after them: the line comes 5 s into a search and
    // goes when the source answers, and the filters stay put under the source chips they narrow.
    // As for the search's Try again, so for a source's own: its line stays put while it says the same thing
    // Order: filters, "Search couldn't finish", the sources' line, the results
    const old = $(':scope > .snotes:not(#sfailure)', content);
    const kept = notes && old && old.pmNotes === notes ? old : null;
    [...content.childNodes].forEach((n) => { if (n !== kept && n !== failure) n.remove(); });
    if (failure && !failure.isConnected) content.prepend(failure);
    if (notes && !kept) { if (failure) failure.insertAdjacentHTML('afterend', notes); else content.insertAdjacentHTML('afterbegin', notes); const n = $(':scope > .snotes:not(#sfailure)', content); if (n) n.pmNotes = notes; }
    content.insertAdjacentHTML('afterbegin', facetBar); content.insertAdjacentHTML('beforeend', rest);
    for (const k of ['artist', 'album']) {
      const g = $(`[data-skind="${k}"] > .grid`, content); if (!g) continue;
      const ids = g.pmIds = shown[k].slice(0, 12).map((h) => h.id ?? h.title); const was = rowLeft[k];
      if (was && was.left && g.scrollWidth > g.clientWidth) {
        // (the covers are one width: the first one in view then, and how far it was slid)
        const t = $$(':scope > .tile', g); const step = t.length > 1 ? t[1].getBoundingClientRect().left - t[0].getBoundingClientRect().left : 0;
        const i = step > 0 ? Math.floor((was.left + 1) / step) : -1; const j = i >= 0 ? ids.indexOf(was.ids[i]) : -1;
        g.scrollLeft = j >= 0 ? j * step + was.left - i * step : was.left;
      }
      g.onscroll = () => { if (g.scrollWidth > g.clientWidth) rowLeft[k] = { left: g.scrollLeft, ids }; };
    }
    if (filtersFocused && document.activeElement === document.body) ($('#sresults .facets [data-facet]') || $('#scopechips [aria-pressed="true"]'))?.focus({ preventScroll: true });
    // A facet chip keeps the focus across the re-render (or it moves to the first chip, after Clear)
    $$('[data-facet]', box).forEach((b) => b.onclick = () => {
      const key = b.dataset.facet; const [f, ...rest] = key.split(':'); const v = rest.join(':');
      if (!f) run.facets = {}; else run.facets[f] = run.facets[f] === v ? null : v;
      renderSearchBody(run);
      focusAfterFacet(key);
    });
    const cf = $('#sclearfacets', box);
    if (cf) cf.onclick = () => { run.facets = {}; renderSearchBody(run); focusAfterFacet(''); };
    searchKeys.keep(`${run.q}|${run.scope}`);
    $$('[data-stag]', box).forEach((b) => b.onclick = () => setView('discover', { tag: b.dataset.stag }));
    const sa = $('[data-sallsongs]', box); if (sa) sa.onclick = () => {
      const had = document.activeElement === sa;
      run.allSongs = true; renderSearchBody(run);
      if (had && (!document.activeElement || document.activeElement === document.body)) {
        const row = $('[data-skind="song"] .srow[data-srow="6"]', box) || $('[data-skind="song"] .srow[data-srow]', box);
        const to = row && $$('button, a[href], [tabindex]:not([tabindex="-1"])', row).find((el) => el.getClientRects().length && !el.disabled);
        (to || search).focus({ preventScroll: true });
      }
    };
    // Bind: rows and tiles use the shared components.
    const songsSec = $('[data-skind="song"]', box);
    if (songsSec && byKind.song.length) { const ss = byKind.song.slice(0, songCap).map((h) => ({ ...h, artist: h.subtitle })); bindSongRows(songsSec, ss, { play: (list, k, ...o) => { keepResult('song', list[k]); return playSongs(list, k, ...o); } }); enableSelect(songsSec, ss); }
    dropStaleSelect(); // (no songs left to select from)
    for (const kind of ['album', 'artist']) { const sec = $(`[data-skind="${kind}"]`, box); if (sec && shown[kind].length) bindItemTiles(sec, shown[kind].slice(0, 12), kind); }
    $$('[data-sother]', box).forEach((r) => r.onclick = () => { const [k, n] = r.dataset.sother.split(':'); const h = byKind[k][Number(n)]; if (k === 'person') setView('person', h.id); else if (k === 'podcast' && !podOff() && (h.sources.includes('podcasts') || h.feed_url || String(h.id || '').startsWith('feed:'))) setView('podcast', { id: h.id, ...(h.feed_url ? { feed: h.feed_url } : {}) }); else if (k === 'playlist' && h.sources.includes('library')) setView('playlist', h.id); else { const shared = k === 'playlist' ? sharedOf(h) : null; if (shared) setView('shared', shared); else openWebOrTell(h.page); } });
    const openTop = () => { keepResult(top.kind, top); const si = sourceItemOf(top); if (si) return setView('source-item', si); setView('item', { kind: top.kind === 'song' ? 'song' : top.kind, id: top.id }); };
    const to = $('[data-sopen="top"]', box); if (to) to.onclick = inAppClick(openTop);
    const topCard = $('#stop .toprow', box); if (topCard && to) topCard.onclick = (e) => { if (e.target.closest('button, a') || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || String(window.getSelection()).trim()) return; openTop(); };
    const tp = $('[data-splaytop]', box);
    if (tp) {
      if (keepTpAnchor) state.startAnchor.el = tp;
      if (keepTpSpin) { tp.classList.add('starting'); state.starting.anchor = tp; }
      tp.onclick = (e) => { const btn = e.currentTarget; if (top.kind === 'song') return playSongs([{ ...top, artist: top.subtitle }], 0, 'replace', null, btn); const si = sourceItemOf(top); if (si) return playSourceItemTarget(top, si, btn.isConnected ? btn : (state.startAnchor && state.startAnchor.el) || btn); const artist = phoneArtistOf(top.kind, top); if (artist) return playItemPage(artist, btn); return readAndPlay(top.title || '', (signal) => api('GET', `/item/${top.kind}/${encodeURIComponent(top.id)}`, undefined, signal ? { signal } : {}), (pg, ask, turn, gen) => playSongs(pg.songs || [], 0, 'replace', pg.plays_from, btn.isConnected ? btn : (state.startAnchor && state.startAnchor.el) || btn, { artist: pg.artist && pg.artist.name, album: pg.title, image: pg.image }, { ask, gen, ...(turn ? { turn } : {}) })); };
    }
    $$('[data-sretry]', box).forEach((b) => b.onclick = () => { searchRuns.delete(searchKey(run.q, run.scope)); startSearch(run.q, run.scope).rowLeft = run.rowLeft; render(); search.focus(); });
    // (Settings › Discover holds the node's contact: its field takes the keyboard, ready to type)
    $$('[data-scontact]', box).forEach((b) => b.onclick = openContact);
    const songList = byKind.song.slice(0, songCap).map((h) => ({ ...h, artist: h.subtitle }));
    run.lastShown = { byKind, shown, songs: songList, top };
    restoreSearchFocus(savedFocus, box, run.lastShown, run);
  };
