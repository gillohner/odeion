  // Smart collections: tag-first editor, unified songs across sources, personal play order (ADR 0015).
  const SMART_REACHES = [
    ['me', 'me', 'Your own tags, library, bookmarks, and TIDAL and Qobuz favourites'],
    ['following', 'people I follow', 'Songs they tagged on Pubky'],
    ['friends', 'friends', 'Mutual follows on Pubky'],
    ['all', 'everyone', 'Public tags across Pubky'],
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
          connect: r.connect || [],
          sites: r.sites || [],
          tags: r.tags || [],
          tagged_by: r.tagged_by || [],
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
    if (t.tagged_by && t.tagged_by.length) {
      const who = t.tagged_by.slice(0, 3).map((x) => x.name || shortKey(x.key)).join(', ');
      bits.push(`<span class="muted small">tagged by ${esc(who)}</span>`);
    }
    return bits.length ? `<div class="sub">${bits.join(' · ')}</div>` : '';
  };

  const smartMetaLine = (p, d) => {
    const bits = [];
    const tags = (p.tags || []).filter(Boolean);
    if (tags.length) {
      const rLabel = (SMART_REACHES.find(([k]) => k === (p.reach || 'me')) || SMART_REACHES[0])[1];
      bits.push(`<div class="chips smmeta-tags">${tags.map((l) => tagChip(l, { attrs: `data-smtaggo="${esc(l)}"`, title: `Open #${l}` })).join('')}<span class="muted small">${tags.length > 1 && p.match === 'all' ? 'all tags · ' : ''}tagged by ${esc(rLabel)}</span></div>`);
    }
    if (d.unchecked) bits.push(`<p class="muted small" id="smunchecked">${countOf(d.unchecked, 'songs')} left out because a rule cannot be checked on them.</p>`);
    if (d.network_note) bits.push(`<p class="muted small">${esc(d.network_note)}</p>`);
    return bits.join('');
  };

  const renderSmartPage = async (api) => {
    loading();
    const sid = state.viewArg;
    let d;
    try { d = await api('GET', `/smart/${encodeURIComponent(sid)}/tracks`); }
    catch (e) { main.innerHTML = backBtn('playlists', 'Collections') + failedHtml(e); return; }
    if (state.view !== 'smart' || state.viewArg !== sid) return;
    state.itemTitle = d.playlist.name;
    // (already here in full: Play must not read them one by one again)
    rememberTracks(d.tracks); rememberTracks((d.items || []).map((r) => r.track));
    const songs = smartSongsOf(d);
    const playable = songs.filter((t) => !t.unavailable && (t.track_id != null || t.uri));
    const covers = (Array.isArray(d.items) && d.items.length
      ? d.items.map((it) => (it.track && it.track.album && it.track.album.id != null ? `/v1/library/albums/${it.track.album.id}/cover` : safeImg(it.image)))
      : (d.tracks || []).map((t) => (t.album && t.album.id != null ? `/v1/library/albums/${t.album.id}/cover` : null)));
    const smartWhat = smartSummary(d.playlist);
    main.innerHTML = backBtn('playlists', 'Collections') + `<div class="hero">${mosaic(covers, d.playlist.name)}<div><div class="eyebrow">Smart collection · updates automatically</div><h1>${esc(d.playlist.name)}</h1><p class="sub">${countOf(songs.length, 'songs')}${d.matched > songs.length ? ` of ${d.matched} that match` : ''}${songs.length && playable.length < songs.length ? ` · ${playable.length ? `${playable.length} play here` : 'none can play here right now'}` : ''}${smartWhat ? ` · ${esc(smartWhat)}` : ''}</p>${smartMetaLine(d.playlist, d)}
        <div class="actions" style="margin-top:12px"><button class="btn primary" id="smplay" ${playable.length ? '' : `disabled title="${esc(songs.length ? 'None of these songs is on your services' : 'Nothing to play yet')}"`}>${icon('play')} Play</button>${playable.length > 1 ? `<button class="btn" id="smshuffle">${icon('shuffle')} Shuffle</button>` : ''}<button class="btn ghost" id="smedit">${icon('settings')} Edit</button></div></div></div>`
      + `<section class="section" id="smsongs"><div class="section-head"><h3>Songs</h3></div>${songs.length ? songRows(songs, { numbers: 'index', badge: true, under: smartRowUnder(songs) }) : '<p class="muted small">No song matches these rules right now.</p>'}</section>`;
    $('[data-back]', main).onclick = () => goBack('playlists');
    $$('[data-smtaggo]', main).forEach((b) => b.onclick = () => setView('tag', b.dataset.smtaggo));
    if (songs.length) { bindSongRows($('#smsongs'), songs, {}); enableSelect($('#smsongs'), songs); }
    $('#smplay').onclick = (e) => playSongs(playable, 0, 'replace', null, e.currentTarget, undefined, { shuffle: false });
    if (playable.length) stickyHead(d.playlist.name, (el) => playSongs(playable, 0, 'replace', null, el, undefined, { shuffle: false }));
    const smsh = $('#smshuffle');
    if (smsh) smsh.onclick = (e) => playSongs(playable, 0, 'replace', null, e.currentTarget, undefined, { shuffle: true });
    $('#smedit').onclick = () => setView('smart-edit', sid);
  };

  const renderSmartEdit = async (api) => {
    const sid = state.viewArg;
    const draft = sid === 'new' && state.smartDraft ? state.smartDraft : null;
    if (sid === 'new') state.smartDraft = null;
    let cur = draft
      ? { name: draft.name || '', reach: draft.reach || 'all', tags: [...(draft.tags || [])], match: draft.match || 'any', rules: [], matches: 'all', sort: 'random', limit: 100, seeds: [], minutes: null, exclude: {} }
      : { name: '', reach: 'me', tags: [], match: 'any', rules: [], matches: 'all', sort: 'random', limit: 100, seeds: [], minutes: null, exclude: {} };
    if (sid && sid !== 'new') {
      loading();
      try { cur = await api('GET', `/smart/${encodeURIComponent(sid)}`); }
      catch (e) { if (state.view !== 'smart-edit' || state.viewArg !== sid) return; main.innerHTML = backBtn('playlists', 'Collections') + failedHtml(e); return; }
    }
    if (state.view !== 'smart-edit' || state.viewArg !== sid) return;
    // (`bookmark` is the API's name for the same rule)
    cur.rules = (Array.isArray(cur.rules) ? cur.rules : []).map((r) => (r.field === 'bookmark' ? { ...r, field: 'favourite' } : r));
    if (!Array.isArray(cur.tags)) cur.tags = [];
    cur.reach = cur.reach || 'me';
    cur.match = cur.match || 'any';
    let prevGen = 0; let t = null; let prevAbort = null; let busyEdit = null; let delTimer = null; let moreOpen = null; let drawn = false; const nav = navGen;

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
      const keep = drawn ? keepPlace(true) : null;
      drawn = true;
      const phone = phoneMode();
      const openMore = moreOpen !== null ? moreOpen : usesDetailedRules();
      const reach = cur.reach || 'me';
      const tags = cur.tags || [];
      const sorts = phone ? SMART_SORTS.filter(([k]) => !['most_played', 'least_recent'].includes(k) || cur.sort === k) : SMART_SORTS;
      const tagDraft = $('#smtagq', main)?.value || '';
      main.innerHTML = backBtn('playlists', 'Collections') + pageHead(sid === 'new' ? 'New smart collection' : 'Edit smart collection')
        + `<div class="smartedit"><label class="field"><span>Name</span><input class="input" id="smname" value="${esc(cur.name)}" placeholder="Late-night ambient"></label>
          <div class="field"><span>Songs tagged</span>
            <div class="chips" id="smtags">${tags.map((tg, i) => { const c = tagColour(tg); const st = `--tag-bg:${tagRgba(c, 0.3)};--tag-line:${tagRgba(c, 0.5)}`; return `<span class="ptag own" style="${st}"><span class="ptag-l">${esc(tg)}</span><button type="button" class="chipx" data-smtagrm="${i}" aria-label="Remove ${esc(tg)}" title="Remove">×</button></span>`; }).join('')}<input class="input sm" id="smtagq" value="${esc(tagDraft)}" placeholder="add a tag…" maxlength="20" autocomplete="off" aria-label="Add a tag"><select class="input sm" id="smtagmatch" aria-label="Tag match"><option value="any" ${cur.match !== 'all' ? 'selected' : ''}>any of these tags</option><option value="all" ${cur.match === 'all' ? 'selected' : ''}>all of these tags</option></select></div>
            <div id="smtaghits" class="smtaghits"></div>
          </div>
          <div class="field"><span>Tagged by</span>
            <div class="reachopts" role="radiogroup" aria-label="Tagged by">${SMART_REACHES.map(([val, lbl, hint]) => {
              const shownHint = (phone && val === 'me') ? 'Your own tags, songs on this phone, and bookmarks' : hint;
              return `<button type="button" class="reachopt ${reach === val ? 'on' : ''}" role="radio" aria-checked="${reach === val}" data-smreach="${val}"><span class="reach-lbl">${esc(lbl)}</span><span class="reach-hint">${esc(shownHint)}</span></button>`;
            }).join('')}</div>
          </div>
          <details class="smmore" id="smmore"${openMore ? ' open' : ''}>
            <summary>More rules <span class="muted small">${phone ? '(artist, year, bookmark, sort, limit…)' : '(genre, year, plays, sort, limit…)'}</span></summary>
            <div class="smmore-body">
              ${phone ? '' : `<div class="field"><span>Start from</span><div class="chips" id="smseeds">${(cur.seeds || []).map((sd, i) => `<span class="chip">${esc(sd.label || `${sd.kind} ${sd.id}`)} <button class="icon-btn" data-smseedrm="${i}" aria-label="Remove ${esc(sd.label || sd.kind)}" title="Remove">${icon('close')}</button></span>`).join('')}<input class="input sm" id="smseedq" placeholder="a song, artist, album or genre…" autocomplete="off" aria-label="Add a seed"></div><div id="smseedhits" class="list"></div><p class="muted small">With seeds, the collection grows from songs like these (same genres, then the same artists); the rules below then narrow it.</p></div>`}
              <p class="small">Songs that match <select class="input sm" id="smmatch" aria-label="Match"><option value="all" ${cur.matches !== 'any' ? 'selected' : ''}>all</option><option value="any" ${cur.matches === 'any' ? 'selected' : ''}>any</option></select> of these rules:</p>
              <div id="smrules">${cur.rules.map((r, i) => smartRuleRow(r, i)).join('')}</div>
              <button class="btn sm ghost" id="smadd">${icon('plus')} Add a rule</button>
              <div class="toolbar" style="margin-top:12px"><label class="small">Order <select class="input sm" id="smsort">${sorts.map(([k, l]) => `<option value="${k}" ${cur.sort === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label><label class="small">At most <input class="input sm" id="smlimit" type="number" min="1" max="1000" value="${cur.limit || 100}"> songs</label><label class="small">or <input class="input sm" id="smminutes" type="number" min="0" max="6000" value="${cur.minutes || ''}" placeholder="any"> minutes</label></div>
              <div class="toolbar"><label class="small">Leave out artists <input class="input sm" id="smexart" value="${esc(((cur.exclude || {}).artists || []).join(', '))}" placeholder="comma-separated"></label>${phone ? '' : `<label class="small">genres <input class="input sm" id="smexgen" value="${esc(((cur.exclude || {}).genres || []).join(', '))}" placeholder="comma-separated"></label><label class="small">songs played in the last <input class="input sm" id="smexdays" type="number" min="0" value="${(cur.exclude || {}).played_within_days || ''}" placeholder="0"> days</label>`}</div>
            </div>
          </details>
          <div class="toolbar" style="margin-top:12px"><button class="btn primary" id="smsave">${icon('check')} Save</button>${sid !== 'new' ? `<button class="btn danger" id="smdel">${icon('trash')} Delete</button>` : ''}</div></div>
        <section class="section"><div class="section-head"><h3>Preview</h3><span class="muted small" id="smcount"></span></div><div id="smnotes"></div><div id="smprev"><p class="muted small">Add a tag, rule, or seed to see which songs match.</p></div></section>`;
      $('[data-back]', main).onclick = () => goBack('playlists');
      const det = $('#smmore', main);
      if (det) det.ontoggle = () => { moreOpen = det.open; };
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
        const days = phone ? (ex.played_within_days || 0) : (Number($('#smexdays')?.value) || 0);
        const genres = phone ? (ex.genres || []) : list('#smexgen');
        cur = {
          ...cur,
          name: $('#smname').value,
          reach: cur.reach || 'me',
          tags: cur.tags || [],
          match: $('#smtagmatch')?.value || 'any',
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
      const filled = () => cur.rules.filter((r) => !(typeof r.value === 'string' && !r.value.trim()));
      const body = () => ({
        name: cur.name,
        reach: cur.reach || 'me',
        tags: cur.tags || [],
        match: cur.match || 'any',
        rules: filled(),
        matches: cur.matches,
        sort: cur.sort,
        limit: cur.limit,
        seeds: cur.seeds || [],
        ...(cur.minutes ? { minutes: cur.minutes } : {}),
        ...(cur.network_limit ? { network_limit: cur.network_limit } : {}),
        exclude: cur.exclude || {},
      });

      // (more tags than the node takes for these rules: it says so)
      const overTags = (n = (cur.tags || []).length) => {
        const all = cur.reach !== 'me' && cur.match === 'all'; const most = cur.reach === 'me' ? 20 : all ? 3 : 5;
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
          const tb = $('#smtagq', main); if (tb) tb.value = '';
          const hits = $('#smtaghits', main); if (hits) hits.innerHTML = '';
          return undefined;
        }
        if (overTags(cur.tags.length + fresh.length)) return false;
        cur.tags = [...cur.tags, ...fresh];
        const tb = $('#smtagq', main); if (tb) tb.value = '';
        draw(focus || `[data-smtagrm="${cur.tags.length - 1}"]`);
        preview();
        return true;
      };
      $$('[data-smtagrm]', main).forEach((b) => b.onclick = () => {
        const i = Number(b.dataset.smtagrm);
        sync();
        cur.tags.splice(i, 1);
        draw(cur.tags.length ? `[data-smtagrm="${Math.min(i, cur.tags.length - 1)}"]` : '#smtagq');
        preview();
      });
      let tagTimer = null;
      const tagBox = $('#smtagq', main);
      const tagHits = $('#smtaghits', main);
      if (tagBox) {
        tagBox.enterKeyHint = 'done';
        tagBox.onkeydown = (e) => {
          if (e.isComposing || e.keyCode === 229) return; // (Enter ends a word of an input method)
          if (e.key === 'Enter' && e.repeat) { e.preventDefault(); return; }
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            if (addTag(tagBox.value) === 'empty' && e.key === 'Enter') { toast('Enter a tag', 'error'); tagBox.focus({ preventScroll: true }); }
          }
        };
        tagBox.oninput = () => {
          clearTimeout(tagTimer);
          if (tagBox.value.includes(',')) {
            if (addTag(tagBox.value) === 'empty') { tagBox.value = ''; if (tagHits) tagHits.innerHTML = ''; }
            return;
          }
          const q = cleanTag(tagBox.value);
          if (!q) { tagHits.innerHTML = ''; return; }
          tagTimer = setTimeout(async () => {
            try {
              const res = await api('GET', `/search/tags?prefix=${encodeURIComponent(q)}`);
              const live = $('#smtagq', main);
              const hits = $('#smtaghits', main); // (the page may have been drawn again meanwhile)
              if (!hits || !live || cleanTag(live.value) !== q) return;
              const mine = (res.mine || []).map((t) => ({ label: t.label, note: `Your tag · ${t.count}`, own: true }));
              const others = [...new Set(res.others || [])].filter((l) => !mine.some((m) => m.label === l)).map((l) => ({ label: l, note: 'On Pubky', own: false }));
              const all = [...mine, ...others].filter((x) => !(cur.tags || []).includes(x.label)).slice(0, 10);
              hits.innerHTML = all.length
                ? `<div class="chips" style="margin-top:6px;margin-bottom:0">${all.map((x, k) => `<button type="button" class="chip ${x.own ? 'on' : ''}" data-smtagpick="${esc(x.label)}" title="${esc(x.note)}">#${esc(x.label)} <span class="count">${esc(x.note)}</span></button>`).join('')}</div>`
                : '';
              $$('[data-smtagpick]', hits).forEach((b) => b.onclick = () => addTag(b.dataset.smtagpick, shellMode() === 'phone' && !keyedLast ? null : '#smtagq'));
            } catch { if (tagHits) tagHits.innerHTML = ''; }
          }, 180);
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

      let st = null;
      const seedBox = $('#smseedq', main);
      if (seedBox) seedBox.oninput = () => {
        clearTimeout(st);
        const q = seedBox.value.trim();
        const hits = $('#smseedhits');
        if (q.length < 2) { hits.innerHTML = ''; return; }
        st = setTimeout(async () => {
          try {
            const r = await api('GET', `/library/search?q=${encodeURIComponent(q)}&limit=5`);
            const live = $('#smseedq', main);
            if (!$('#smseedhits') || !live || live.value.trim() !== q) return;
            const cands = [
              ...(r.artists || []).map((a) => ({ kind: 'artist', id: a.id, label: `${a.name} (artist)` })),
              ...(r.albums || []).map((a) => ({ kind: 'album', id: a.id, label: `${a.title} (album)` })),
              ...(r.genres || []).map((g) => ({ kind: 'genre', id: g.id, label: `${g.name} (genre)` })),
              ...(r.tracks || []).map((t) => ({ kind: 'track', id: t.id, label: `${t.title}${artists(t) ? ' · ' + artists(t) : ''}` })),
            ].filter((c) => c.id != null).slice(0, 8);
            hits.innerHTML = cands.map((c, k) => `<button class="list-row clickable" data-smseed="${k}"><div class="grow"><div class="name">${esc(c.label)}</div></div></button>`).join('');
            $$('[data-smseed]', hits).forEach((b) => b.onclick = () => { sync(); cur.seeds = [...(cur.seeds || []), cands[Number(b.dataset.smseed)]]; draw(shellMode() === 'phone' && !keyedLast ? `[data-smseedrm="${cur.seeds.length - 1}"]` : '#smseedq'); preview(); });
          } catch { hits.innerHTML = ''; }
        }, 250);
      };
      $$('[data-smseedrm]', main).forEach((b) => b.onclick = () => { const i = Number(b.dataset.smseedrm); sync(); cur.seeds.splice(i, 1); draw(cur.seeds.length ? `[data-smseedrm="${Math.min(i, cur.seeds.length - 1)}"]` : '#smseedq'); preview(); });

      const runPreview = async (refocus = false) => {
        if (state.view !== 'smart-edit' || !$('#smname')) return;
        sync();
        const box = $('#smprev'); const notes = $('#smnotes'); const cnt = $('#smcount');
        if (!box) return;
        const pg = ++prevGen;
        if (!(cur.tags || []).length && !filled().length && !(cur.seeds || []).length) {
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
        try {
          const r = await api('POST', '/smart/preview', { ...body(), limit: Math.min(cur.limit, 20) }, { signal: ac.signal });
          if (pg !== prevGen || state.view !== 'smart-edit' || !$('#smname')) return;
          const noteBits = [];
          if (r.unchecked) noteBits.push(`<p class="muted small" id="smuncheck">${countOf(r.unchecked, 'songs')} left out because a rule cannot be checked on them.</p>`);
          if (r.network_note) noteBits.push(`<p class="muted small">${esc(r.network_note)}</p>`);
          if (notes) notes.innerHTML = noteBits.join('');
          if (cnt) cnt.textContent = `${countOf(r.matched, 'songs')} match${r.unchecked ? ` · ${countOf(r.unchecked, 'songs')} left out` : ''}`;
          const songs = smartSongsOf(r);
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
              if (!BUSY.has(b)) busy(b, () => busyEdit.p.catch(() => {}), { type: 'redrawn' });
              if (Date.now() - busyEdit.at >= 150) b.classList.add('is-spinning');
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
          if (added !== true) { $('#smtagq').value = ''; const hits = $('#smtaghits', main); if (hits) hits.innerHTML = ''; }
          $('#smsave').focus({ preventScroll: true });
        }
        sync();
        if (!cur.name.trim()) { toast('Give it a name', 'error'); $('#smname').focus(); return; }
        if (overTags()) { $('#smtagq').focus(); return; }
        const liveBtn = $('#smsave');
        const had = document.activeElement === liveBtn;
        const wa = had ? watchAct(true, '#smsave') : null;
        clearTimeout(delTimer); delTimer = null;
        const delBtn = $('#smdel', main);
        if (delBtn && delBtn.dataset.armed) { delete delBtn.dataset.armed; delBtn.innerHTML = `${icon('trash')} Delete`; }
        const p = (async () => {
          try {
            const saved = sid === 'new' ? await api('POST', '/smart', body()) : await api('PUT', `/smart/${encodeURIComponent(sid)}`, body());
            toast(`Saved “${saved.name}”`); // (busyEdit stays: the editor stands until Back has come, and saves no second time)
            if (editor()) {
              // Replace the new-collection editor so Back returns to where it was opened (never the empty form);
              // when editing an existing one from its page, pop back to that page instead of stacking a duplicate.
              if (sid !== 'new' && saved.id === sid && navDepth > 0 && history.state?.fromPath === pathFor('smart', saved.id)) goBack('playlists');
              else setView('smart', saved.id, 'replace');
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
            try { await api('DELETE', `/smart/${encodeURIComponent(sid)}`); toast('Smart collection deleted'); if (editor()) setView('playlists'); }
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
      preview();
      if (keep) keep();
      if (focusSel) { const to = $(focusSel, main); if (to) to.focus({ preventScroll: true }); }
    };
    draw();
  };
