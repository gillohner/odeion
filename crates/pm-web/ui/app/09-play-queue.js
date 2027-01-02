  const hitItem = (h, album, albumId) => ({ uri: h.uri || `${h.source || 'tidal'}:track:${h.id.replace(/^track:/, '')}`, title: h.title, artist: h.creator || '', album: album || h.album || '', album_id: albumId || (h.album_url ? idOf(h.album_url) : null) || null, duration_ms: h.duration_ms || null, image: h.image || null });
  // (`press`: a Play press starts it; a song ending, a skip, a retry or a queue change starts none)
  const isAudioMime = (ct) => /^audio\/|octet-stream|mpegurl|video\/mp2t/i.test(String(ct || '').split(';')[0].trim());
  const recordBrowserListen = (it) => {
    // A song moved in from a zone was counted there already
    if (it.track_id != null && !it.moved && offers('listens')) api('POST', '/library/history', { track_id: it.track_id, zone: 'browser' }).catch(() => {});
    // Phone mode or listener on node: a streaming song is recorded locally (and queued as a listen if Pubky listen history is on)
    else if ((phoneMode() || isListener()) && it.uri && !it.moved && offers('listens')) api('POST', '/library/history', { uri: it.uri, title: it.title || undefined, artist: it.artist || undefined, album: it.album || undefined, image: it.image || undefined, duration_ms: it.duration_ms || undefined, zone: 'browser' }).catch(() => {});
    it.moved = false;
  };
  const POD_WRITER = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  let podProgSeq = 0;
  const nextPodMeta = () => ({ writer: POD_WRITER, seq: ++podProgSeq });
  const podOff = () => (state.sources || []).some((x) => x.id === 'podcasts' && x.enabled === false);
  let podProgAt = 0; let podProgKey = ''; let podSeekPending = null; let podEndedIt = null;
  const POD_RATES = [0.8, 1, 1.25, 1.5, 2];
  const isPodcastEp = (it) => !!(it && (it.ep_id || /^podcasts:track:/.test(it.uri || '')));
  const podcastSpeed = (set) => {
    if (set !== undefined) {
      const nearest = POD_RATES.reduce((a, b) => (Math.abs(b - Number(set)) < Math.abs(a - Number(set)) ? b : a), 1);
      state.podRate = nearest;
      try { if (nearest === 1) localStorage.removeItem('pm.podRate'); else localStorage.setItem('pm.podRate', String(nearest)); } catch { /* private window */ }
      return nearest;
    }
    if (state.podRate) return state.podRate;
    let stored = 1;
    try { stored = Number(localStorage.getItem('pm.podRate') || 1); } catch { stored = 1; }
    state.podRate = POD_RATES.reduce((a, b) => (Math.abs(b - stored) < Math.abs(a - stored) ? b : a), 1);
    return state.podRate;
  };
  const applyPodcastSpeed = (it) => {
    if (state.natOn || state.ytOn) return;
    const rate = isPodcastEp(it) ? podcastSpeed() : 1;
    try {
      audioEl.playbackRate = rate;
      if ('preservesPitch' in audioEl) audioEl.preservesPitch = true;
    } catch { /* unsupported */ }
  };
  const podReady = () => (state.natOn ? !!(nat.status && nat.status()) : !state.ytOn && audio.readyState >= 1);
  const stopMidPickUp = () => {
    const m = state.midRetry;
    if (!m) return null;
    m.cancelled = true;
    const active = !!(m.timer || m.asking);
    if (m.asking) { m.asking.abort(); m.asking = null; }
    if (m.timer) { clearTimeout(m.timer); m.timer = null; }
    return active ? m : null;
  };
  const browserPlay = (i, startAt, press = false, preloaded = null) => {
    const preloadedBlobUrl = preloaded && typeof preloaded === 'object' ? preloaded.url : preloaded;
    const preloadedBytes = preloaded && typeof preloaded === 'object' ? (preloaded.bytes || 0) : 0;
    const it = state.browserQueue[i];
    const effStart = startAt != null ? startAt : (it && it.resume_ms > 5000 ? it.resume_ms / 1000 : 0);
    state.restoredAt = null;
    // A pick-up still due for a song that broke off mid-song is off: this play is the one on. A
    // new play gets its own pick-up; a retry of the same song where it was keeps the one it used.
    if (state.midRetry) { stopMidPickUp(); if (!(state.midRetry.it === it && effStart > 0)) state.midRetry = null; }
    // The end of the queue: the last song stays on the bar, stopped, ready to play again
    if (!it && i >= state.browserQueue.length && state.browserQueue.length) { clearPreload(); audio.pause(); if (activeBlobUrl) { releaseActiveBlob(); if (!state.natOn && !state.ytOn) { audioEl.removeAttribute('src'); audioEl.load(); } } try { audio.currentTime = 0; } catch { /* not loaded */ } renderBar(); return; }
    if (!it) { clearPreload(); audio.pause(); releaseActiveBlob(); if (state.ytOn) { yt.stop(); state.ytOn = false; ytPanel(null); } state.browserIndex = -1; renderBar(); return; }
    const prevIt = state.browserQueue[state.browserIndex];
    if (prevIt && prevIt !== it && prevIt !== podEndedIt && prevIt.ep_id && podReady()) {
      reportPodcastProgress(prevIt, browserTime() * 1000, true, false);
    }
    if (prevIt === podEndedIt) podEndedIt = null;
    podSeekPending = effStart > 0 && it && it.ep_id && !state.ytOn ? it : null;
    state.browserIndex = i;
    const yid = ytStreamHere() ? null : ytOf(it.uri);
    if (ytStreamHere() && ytOf(it.uri)) {
      if (!Array.isArray(state.sources)) {
        loadSources().then(() => {
          if (state.browserQueue[state.browserIndex] === it && state.browserIndex === i) browserPlay(i, startAt, press, preloaded);
        }).catch(() => {
          if (state.browserQueue[state.browserIndex] === it && state.browserIndex === i) {
            audio.pause(); renderBar(); queueShown();
            toast('YouTube is turned off in Settings › Music services.', 'error');
          }
        });
        return;
      }
      if (!ytEnabledHere()) {
        clearPreload(); audio.pause();
        if (activeBlobUrl) releaseActiveBlob();
        audioEl.removeAttribute('src'); audioEl.load();
        useNative(false);
        toast(`“${itemName(it)}”: YouTube is turned off in Settings › Music services.`, 'error');
        if (state.browserIndex === i && i + 1 < state.browserQueue.length) { browserPlay(i + 1, 0, press); return; }
        renderBar(); queueShown();
        return;
      }
    }
    if (yid) {
      clearPreload();
      if (audioEl.getAttribute('src')) { audioEl.pause(); audioEl.removeAttribute('src'); audioEl.load(); }
      releaseActiveBlob();
      useNative(false);
      state.ytOn = true; ytPanel(it);
      yt.open(yid).catch((e) => toast(e.message, 'error'));
      if (hasMediaSession && typeof navigator.mediaSession.setPositionState === 'function') {
        try { navigator.mediaSession.setPositionState(); } catch {}
      }
      mediaSessionUpdate(it); renderBar(); queueShown();
      return;
    }
    if (state.ytOn) { yt.stop(); state.ytOn = false; ytPanel(null); }
    if (/^deezer:/.test(it.uri || '') && !state.previewNoted) { state.previewNoted = true; toast('Deezer plays a 30-second preview of each song without a Deezer partner account'); }
    if (!preloadedBlobUrl) clearPreload();
    const usedBlob = !!(preloadedBlobUrl && !nativeFor(it, itemUrl(it)));
    // Clearing a previous ended blob leaves <audio> without a src; clear any stale seek before setting the next src.
    if (!audioEl.getAttribute('src')) { try { audioEl.currentTime = 0; } catch {} }
    browserSrc(it, preloadedBlobUrl, preloadedBytes);
    applyPodcastSpeed(it);
    // (a retry opens the song where it was)
    if (effStart > 0) {
      audio.currentTime = effStart;
      if (!state.natOn && !state.ytOn) {
        audio.addEventListener('loadedmetadata', () => {
          applyPodcastSpeed(it);
          if (podSeekPending === it) podSeekPending = null;
          if (state.browserQueue[state.browserIndex] !== it) return;
          try { if (effStart > 1 && Math.abs((audio.currentTime || 0) - effStart) > 1.5) audio.currentTime = effStart; } catch { /* not seekable */ }
          renderBar();
        }, { once: true });
      } else if (state.natOn) {
        audio.addEventListener('loadedmetadata', () => {
          if (podSeekPending === it) podSeekPending = null;
        }, { once: true });
      }
    } else if (!state.natOn && !state.ytOn) {
      audio.addEventListener('loadedmetadata', () => { applyPodcastSpeed(it); }, { once: true });
    }
    if (state.browserRetry && state.browserRetry.asking) { state.browserRetry.asking.stopped = true; state.browserRetry.asking.ac.abort(); state.browserRetry.asking = null; }
    // (counted per song: another song at the same place in a new queue gets its own retry)
    state.browserRetry = state.browserRetry && state.browserRetry.it === it ? state.browserRetry : { it, n: 0 };
    state.browserRetry.gaveUp = null;
    // (the wait goes on only for this same song, as a retry; another song started while one still
    // loads gets its own, so the bar names the song now starting, not the one before)
    // (nor a song of the old queue nobody pressed for, while a Play's songs are still read: that
    // wait stays, readWait)
    const sw = state.starting;
    if (!(sw && sw.zone === BROWSER && (sw.it === it || (sw.reads && !press)))) { startWait('play', BROWSER, it.title || '', false, false, press); state.starting.it = it; }
    nativeAhead();
    const pSeq = browserPauseSeq;
    audio.play().catch(async (e) => {
      // (the app's own player says its failures through its events: nativefailed, nativerefused)
      if (e.name === 'AbortError') { if (state.starting && state.starting.zone === BROWSER && !state.starting.reads && (audio.paused || state.ytOn)) startDone(); return; }
      if (usedBlob) {
        if (browserPauseSeq !== pSeq) {
          if (state.starting && state.starting.zone === BROWSER && !state.starting.reads && (audio.paused || state.ytOn)) startDone();
          return;
        }
        if (state.browserQueue[state.browserIndex] === it) {
          it.moved = true;
          browserPlay(state.browserIndex, effStart, press, null);
        }
        return;
      }
      // (the bar says it in the message's plain words, not the browser's "Failed to load because
      // no supported source was found"; each step below puts its words there too)
      let why = `its source sent no audio ${hereName().toLowerCase()} can play`;
      const was = state.startError;
      // (only this player's start: another zone's start pressed meanwhile isn't failed with this reason)
      if (state.starting && state.starting.zone === BROWSER && !state.starting.reads) startFail(e.name === 'NotSupportedError' ? why[0].toUpperCase() + why.slice(1) : e.message, true);
      const se = state.startError !== was ? state.startError : null;
      const barSays = (msg) => { if (!se || state.startError !== se) return; se.msg = msg; se.at = Date.now(); renderBar(); setTimeout(renderBar, 10500); };
      if (e.name !== 'NotSupportedError') { toast(`Playback: ${e.message}`, 'error'); return; }
      // Ask what came back: a busy node or a proxy in front of it can answer with an error page
      // instead of the file (owner, 2026-10-22: a library FLAC during a big copy)
      // (a service gets up to 30 s to start sending, and its own words then say why: the answer has a
      // little more than that, its text 4 s once it has begun)
      // (only while this song is still the one on: another queue started meanwhile keeps its song; songs
      // taken out or moved before it in the queue meanwhile don't matter)
      const still = () => !!it && state.browserQueue[state.browserIndex] === it;
      const retry = state.browserRetry;
      const probe = new AbortController(); let probeEnd = setTimeout(() => probe.abort(), 35000);
      const mine = { ac: probe, at: effStart, stopped: false };
      if (retry && retry.it === it && still()) retry.asking = mine;
      try {
        const r = await fetch(audio.src, { headers: { range: 'bytes=0-1' }, signal: probe.signal });
        clearTimeout(probeEnd); probeEnd = setTimeout(() => probe.abort(), 4000);
        const ct = r.headers.get('content-type') || '';
        if (!r.ok) {
          let msg = '';
          if (/json/i.test(ct)) { try { const j = await r.json(); if (j && typeof j.error === 'string') msg = j.error.trim().replace(/\.$/, ''); } catch { /* ignore */ } }
          why = msg || `the node answered ${r.status}${r.status >= 500 ? ' (busy or not reachable just now)' : ''}`;
        } else if (!isAudioMime(ct)) why = `the node sent ${ct.split(';')[0] || 'something'} instead of audio`;
      } catch { if (!mine.stopped) why = 'the node did not answer'; } finally { clearTimeout(probeEnd); if (retry && retry.asking === mine) retry.asking = null; }
      if (mine.stopped || !still()) return;
      if (elsewhereRefusal(why)) {
        state.browserRetry.gaveUp = { at: mine.at };
        barSays(why);
        toast(`\u201c${itemName(it)}\u201d: ${why}.`, 'error');
        return;
      }
      if (ytRefusal(it, why)) {
        state.browserRetry.gaveUp = { at: mine.at };
        barSays(`Can\u2019t play here: ${why}`);
        toast(`\u201c${itemName(it)}\u201d: ${why}.`, 'error');
        if (state.browserIndex + 1 < state.browserQueue.length) browserPlay(state.browserIndex + 1);
        return;
      }
      if (state.browserRetry.n < 1) { state.browserRetry.n++; barSays(`Trying again: ${why}`); toast(`“${itemName(it)}” did not start: ${why}. Trying again…`); setTimeout(() => { if (still()) { it.moved = true; browserPlay(state.browserIndex, mine.at); } }, 2000); return; }
      // (the place a later Play tries it from again: browserResume; a Play while the reason is
      // still being asked stops the question and starts again)
      state.browserRetry.gaveUp = { at: mine.at };
      barSays(`Can’t play here: ${why}`);
      toast(`“${itemName(it)}” can't play here: ${why}.${it.track_id != null || /^Too many songs are open at once/i.test(why) ? '' : ' Try another version on the song\u2019s page.'}`, 'error');
    });
    recordBrowserListen(it);
    mediaSessionUpdate(it);
    renderBar();
    queueShown();
  };
  // Hardware media keys and lock-screen controls for browser playback.
  const hasMediaSession = typeof navigator !== 'undefined' && 'mediaSession' in navigator && typeof MediaMetadata === 'function';
  // ---- Safari single-<audio> gapless preload & Media Session state (Part 2) ----
  const PRELOAD_MAX_PHONE = 32 * 1024 * 1024;
  const PRELOAD_MAX_DESKTOP = 64 * 1024 * 1024;
  const isPhoneDevice = () => {
    if (appPlatform() === 'android') return true;
    const ua = navigator.userAgent || '';
    if (/iPhone|iPod/i.test(ua)) return true;
    if (/Android/i.test(ua) && /Mobile/i.test(ua)) return true;
    return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches && Math.min(screen.width || 9999, screen.height || 9999) < 600);
  };
  const preloadMaxBytes = () => (isPhoneDevice() ? PRELOAD_MAX_PHONE : PRELOAD_MAX_DESKTOP);
  const preloadItemKey = (it) => (it ? `${it.id ?? ''}|${it.uri || ''}|${itemUrl(it)}` : '');
  let nextPreload = null;
  let lastPosUpdateAt = 0;
  const clearPreload = () => {
    if (!nextPreload) return;
    const p = nextPreload;
    nextPreload = null;
    const target = p.reader || p.body;
    if (target && target.cancel) {
      Promise.resolve(target.cancel()).catch(() => {}).finally(() => { if (p.ac) try { p.ac.abort(); } catch {} });
    } else if (p.ac) {
      try { p.ac.abort(); } catch {}
    }
    if (p.blobUrl) revokeBlobUrl(p.blobUrl);
  };
  const takePreloadedBlob = (it) => {
    if (!nextPreload) return null;
    const p = nextPreload;
    if (p.key !== preloadItemKey(it) || !p.blobUrl) { clearPreload(); return null; }
    nextPreload = null;
    return { url: p.blobUrl, bytes: p.bytes || 0 };
  };
  const sleepBeforeEnd = () => {
    const at = state.sleepAt[BROWSER];
    if (!at || at <= Date.now()) return false;
    const dur = audioEl.duration;
    if (!Number.isFinite(dur) || dur <= 0) return false;
    const remMs = Math.max(0, (dur - (audioEl.currentTime || 0)) * 1000);
    return (at - Date.now()) <= remMs;
  };
  const bufferedEndTarget = (dur) => (dur <= 1 ? dur * 0.95 : dur - 0.5);
  const bufferedHasRange = (from, to, startMargin = 0.05, endMargin = 0.05) => {
    const b = audioEl.buffered;
    if (!b || !b.length) return false;
    for (let k = 0; k < b.length; k++) {
      if (b.start(k) <= from + startMargin && b.end(k) >= to - endMargin) return true;
    }
    return false;
  };
  const currentTrackBuffered = () => {
    const src = audioEl.getAttribute('src') || '';
    if (!src) return false;
    if (src.startsWith('blob:')) return true;
    // Only preload after the active <audio> download finishes so slow links don't contend on one track.
    if (audioEl.networkState === 2 && !audioEl.ended) return false;
    const dur = audioEl.duration;
    const cur = audioEl.currentTime || 0;
    return Number.isFinite(dur) && dur > 0 && bufferedHasRange(cur, bufferedEndTarget(dur), 0.5, 0);
  };
  const nextBrowserTrack = () => {
    const q = state.browserQueue; const r = browserRepeat(); const i = state.browserIndex;
    if (i < 0 || !q.length) return -1;
    if (r === 'one') return i;
    if (i + 1 < q.length) return i + 1;
    if (r === 'all') return 0;
    return -1;
  };
  const preloadTargetUrl = (it) => {
    if (!it || (ytOf(it.uri) && (!ytStreamHere() || !ytEnabledHere())) || isLiveRadio(it) || state.natOn) return null;
    const u = itemUrl(it);
    if (!u || nativeFor(it, u) || it.duration_ms === 0) return null;
    try {
      const abs = new URL(u, location.href);
      if (abs.origin !== location.origin) return null;
      return abs.href;
    } catch { return null; }
  };
  const maybePreloadNext = () => {
    if (!isBrowser() || state.natOn || state.ytOn || state.restoredAt || sleepBeforeEnd()) { clearPreload(); return; }
    if (audioEl.paused || audioEl.ended || !currentTrackBuffered()) return;
    const ni = nextBrowserTrack();
    if (ni < 0 || ni === state.browserIndex) { clearPreload(); return; }
    const nextIt = state.browserQueue[ni];
    const url = preloadTargetUrl(nextIt);
    if (!url) { clearPreload(); return; }
    const key = preloadItemKey(nextIt);
    if (nextPreload && nextPreload.key === key) return;
    clearPreload();
    const cap = Math.max(0, preloadMaxBytes() - activeBlobBytes);
    if (cap <= 0) return;
    const ac = new AbortController();
    const entry = { key, url, ac, body: null, reader: null, blobUrl: null, state: 'loading', bytes: 0 };
    nextPreload = entry;
    const headers = { 'x-pm-ahead': '1', 'x-pm-player': webPlayId, ...(state.token ? { authorization: 'Bearer ' + state.token } : {}) };
    const cancelResp = async (obj) => {
      try { await (obj && obj.cancel && obj.cancel()); } catch {}
      ac.abort();
    };
    fetch(url, { headers, signal: ac.signal }).then(async (resp) => {
      if (nextPreload !== entry || !resp.ok || !resp.body) { await cancelResp(resp.body); throw new Error('preload skipped'); }
      entry.body = resp.body;
      const rawCt = resp.headers.get('content-type');
      const ct = rawCt ? rawCt.split(';')[0].trim() : '';
      if (!isAudioMime(ct)) { await cancelResp(resp.body); throw new Error('preload non-audio type'); }
      const cl = Number(resp.headers.get('content-length') || 0);
      if (cl > cap) { await cancelResp(resp.body); throw new Error('preload exceeds memory cap'); }
      const reader = resp.body.getReader();
      entry.reader = reader;
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (nextPreload !== entry) { await cancelResp(reader); return; }
        total += value.byteLength;
        if (total > cap) { await cancelResp(reader); throw new Error('preload exceeds memory cap'); }
        chunks.push(value);
      }
      entry.reader = null;
      entry.body = null;
      if (nextPreload !== entry) return;
      if (total <= 0) throw new Error('preload empty body');
      const blobUrl = URL.createObjectURL(ct ? new Blob(chunks, { type: ct }) : new Blob(chunks));
      if (nextPreload !== entry) { revokeBlobUrl(blobUrl); return; }
      entry.blobUrl = blobUrl;
      entry.bytes = total;
      entry.state = 'ready';
    }).catch(() => {
      if (nextPreload === entry) {
        if (entry.blobUrl) revokeBlobUrl(entry.blobUrl);
        entry.blobUrl = null;
        entry.state = 'failed';
      }
    });
  };
  const mediaSessionPosition = (force = false) => {
    if (!hasMediaSession || state.natOn || state.ytOn || typeof navigator.mediaSession.setPositionState !== 'function') return;
    const now = Date.now();
    if (!force && now - lastPosUpdateAt < 900) return;
    const dur = audioEl.duration;
    const pos = audioEl.currentTime;
    if (!Number.isFinite(dur) || dur <= 0 || !Number.isFinite(pos) || pos < 0) {
      lastPosUpdateAt = 0;
      try { navigator.mediaSession.setPositionState(); } catch { /* unsupported position state */ }
      return;
    }
    lastPosUpdateAt = now;
    try {
      navigator.mediaSession.setPositionState({ duration: dur, playbackRate: audioEl.playbackRate || 1, position: Math.min(pos, dur) });
    } catch { /* unsupported position state */ }
  };
  // What a song is called on the lock screen, and its cover there
  const mediaWords = (it) => {
    const albumId = albumIdOf(it);
    return { title: itemName(it), artist: it.artist || '', album: it.album || '', artwork: it.image ? [{ src: imgSrc(it.image), sizes: '640x640' }] : albumId ? [{ src: `${location.origin}/v1/library/albums/${albumId}/cover${tokenQ()}`, sizes: '512x512' }] : [] };
  };
  const mediaSessionUpdate = (it) => {
    if (!hasMediaSession) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata(mediaWords(it));
    } catch { /* metadata is a nicety */ }
    mediaSessionPosition(true);
  };
  if (hasMediaSession) {
    // (the bar's steps: right after a reload they go on from the saved song, and Previous past
    // 0:03 starts the song again; before, Next and Previous went from song 1)
    const handlers = { play: () => { if (audio.paused) browserStep({ action: 'toggle' }); }, pause: () => browserPause(), nexttrack: () => browserStep({ action: 'next' }), previoustrack: () => browserStep({ action: 'previous' }), seekto: (d) => { if (d && typeof d.seekTime === 'number') browserSeek(d.seekTime); } };
    for (const [k, f] of Object.entries(handlers)) { try { navigator.mediaSession.setActionHandler(k, f); } catch { /* unsupported action */ } }
    audio.addEventListener('play', () => { try { navigator.mediaSession.playbackState = 'playing'; } catch { /* ignore */ } mediaSessionPosition(true); });
    audio.addEventListener('pause', () => { try { navigator.mediaSession.playbackState = 'paused'; } catch { /* ignore */ } mediaSessionPosition(true); });
    audio.addEventListener('loadedmetadata', () => mediaSessionPosition(true));
    audio.addEventListener('seeked', () => mediaSessionPosition(true));
  }
  const reportPodcastProgress = (it, posMs, force = false, ended = false, keepalive = false) => {
    if (!it || !it.ep_id || (!offers('podcasts') && !phoneMode())) return;
    const dur = Number(it.duration_ms) || (Number.isFinite(audio.duration) && audio.duration > 0 ? Math.round(audio.duration * 1000) : 0);
    const pos = Math.max(0, Math.round(posMs || 0));
    const played = ended || (dur > 0 && pos * 100 >= dur * 95);
    const key = `${it.ep_id}|${played}|${Math.floor(pos / 5000)}`;
    const now = Date.now();
    if (!force && (key === podProgKey || now - podProgAt < 5000)) return;
    podProgKey = key; podProgAt = now;
    it.resume_ms = played ? 0 : pos;
    const body = { position_ms: pos, played, ...nextPodMeta() };
    const path = `/podcasts/progress/${encodeURIComponent(it.ep_id)}`;
    if (keepalive && typeof fetch === 'function') {
      fetch('/v1' + path, { method: 'PUT', headers: { 'content-type': 'application/json', ...(state.token ? { authorization: 'Bearer ' + state.token } : {}) }, body: JSON.stringify(body), keepalive: true }).catch(() => {});
      return;
    }
    api('PUT', path, body).catch(() => {});
  };
  window.addEventListener('pagehide', () => { const cur = state.browserQueue[state.browserIndex]; if (cur && cur.ep_id && podReady() && podSeekPending !== cur) reportPodcastProgress(cur, browserTime() * 1000, true, false, true); });
  audio.addEventListener('progress', maybePreloadNext);
  audio.addEventListener('canplaythrough', maybePreloadNext);
  audio.addEventListener('playing', maybePreloadNext);
  audio.addEventListener('timeupdate', () => { const cur = state.browserQueue[state.browserIndex]; if (cur && cur.ep_id && !audio.paused && podReady() && podSeekPending !== cur) reportPodcastProgress(cur, browserTime() * 1000); });
  audio.addEventListener('pause', () => { const cur = state.browserQueue[state.browserIndex]; if (cur && cur.ep_id && podReady() && podSeekPending !== cur) reportPodcastProgress(cur, browserTime() * 1000, true, false); });
  audio.addEventListener('seeked', () => { const cur = state.browserQueue[state.browserIndex]; if (podSeekPending === cur) podSeekPending = null; if (cur && cur.ep_id && podReady()) reportPodcastProgress(cur, browserTime() * 1000, true, false); });
  // The end of a song in this browser: repeat one replays synchronously on the same <audio>; next swaps any preloaded blob synchronously
  audio.addEventListener('ended', () => {
    { const cur = state.browserQueue[state.browserIndex]; if (cur && cur.ep_id) { podEndedIt = cur; reportPodcastProgress(cur, cur.duration_ms || browserTime() * 1000, true, true); } }
    const r = browserRepeat();
    if (r === 'one') {
      const cur = state.browserQueue[state.browserIndex];
      const dur = audioEl.duration;
      const fullRangeZero = !!cur && Number.isFinite(dur) && dur > 0 && bufferedHasRange(0, bufferedEndTarget(dur), 0.05, 0);
      if (cur && !state.natOn && !state.ytOn && (String(audioEl.getAttribute('src') || '').startsWith('blob:') || fullRangeZero)) {
        if (state.midRetry) { stopMidPickUp(); state.midRetry = null; }
        recordBrowserListen(cur);
        audio.currentTime = 0;
        mediaSessionUpdate(cur);
        renderBar();
        audio.play().catch((e) => {
          if (e && e.name === 'AbortError') return;
          if (state.browserQueue[state.browserIndex] === cur) {
            cur.moved = true;
            browserPlay(state.browserIndex, 0);
          }
        });
        return;
      }
      return browserPlay(state.browserIndex, 0);
    }
    const nextIdx = r === 'all' && state.browserIndex + 1 >= state.browserQueue.length ? 0 : state.browserIndex + 1;
    const nextIt = state.browserQueue[nextIdx];
    const pre = nextIt ? takePreloadedBlob(nextIt) : null;
    browserPlay(nextIdx, undefined, false, pre);
  });
  // A stream that breaks off mid-song (a dropped connection) picks up where it was, once
  // (unless TIDAL or Qobuz stopped it because another device is playing with this account)
  audio.addEventListener('error', async () => {
    if (state.ytOn) return;
    clearPreload();
    const i = state.browserIndex; const it = state.browserQueue[i]; const at = audio.currentTime;
    if (i < 0 || !it || !audio.src || !(at > 0)) return;
    // (a song that didn't open at all, as at a resume place: that is the start's own retry)
    if (audio.readyState < 1 || (audio.error && audio.error.code === 4)) return;
    // (once per play of this song: a new play, even of another song at the same place, starts afresh)
    state.midRetry = state.midRetry && state.midRetry.it === it ? state.midRetry : { it, n: 0 };
    const mine = state.midRetry;
    if (mine.n >= 1) return;
    mine.n++;
    mine.cancelled = false;
    // (only while this play is still the one on: a song started meanwhile keeps playing; songs
    // taken out or moved before it in the queue meanwhile don't matter)
    mine.src = String(audio.src || '').startsWith('blob:') ? webStreamUrl(itemUrl(it)) : audio.src;
    mine.at = at;
    const stillHere = () => !mine.cancelled && state.midRetry === mine && state.browserQueue[state.browserIndex] === it && !(state.natOn && nat.held);
    if (/\/v1\/sources\/(?:tidal|qobuz)\/stream\//.test(mine.src || '')) {
      const ac = new AbortController(); const end = setTimeout(() => ac.abort(), 3000);
      mine.asking = ac;
      let elsewhere = '';
      try {
        const r = await fetch(mine.src, { headers: { range: 'bytes=0-1' }, signal: ac.signal });
        if (!r.ok && /json/i.test(r.headers.get('content-type') || '')) {
          const j = await r.json().catch(() => null);
          const msg = j && typeof j.error === 'string' ? j.error.trim().replace(/\.$/, '') : '';
          if (elsewhereRefusal(msg)) elsewhere = msg;
        }
      } catch { /* probe timeout/abort falls through unless cancelled */ } finally { clearTimeout(end); if (mine.asking === ac) mine.asking = null; }
      if (!stillHere()) return;
      if (elsewhere) {
        state.startError = { zone: BROWSER, title: 'Stopped', msg: elsewhere, at: Date.now() };
        toast(`\u201c${itemName(it)}\u201d: ${elsewhere}.`, 'error');
        renderBar(); setTimeout(renderBar, 10500);
        return;
      }
    }
    mine.timer = setTimeout(() => { mine.timer = null; if (!stillHere()) return; if (!String(mine.src || '').startsWith('blob:') && activeBlobUrl) releaseActiveBlob(); audio.src = mine.src; applyPodcastSpeed(it); audio.currentTime = at; audio.play().catch(() => {}); renderBar(); hereCardAgain(); if (!$('#nowplaying').hidden) renderNowPlaying(); }, 1500);
  });
  // A pick-up still due is off when the listener pauses (the bar, a media key, the sleep timer, a
  // Move): before, 1.5 s later the song went back to where it broke off and played. A seek or
  // Previous takes it to the place asked for at once (before, it was pulled back there too)
  let browserPauseSeq = 0;
  let pauseFromApp = 0;
  audio.addEventListener('pause', () => {
    if (pauseFromApp > 0) { pauseFromApp--; return; }
    browserPauseSeq++;
  });
  const cancelPickUp = stopMidPickUp;
  const browserPause = () => {
    browserPauseSeq++;
    clearPreload();
    if (cancelPickUp()) state.midRetry = null;
    if (!audio.paused) pauseFromApp++;
    audio.pause();
  };
  // (a song brought back that hasn't opened, or one that couldn't play here: a seek moves the
  // place Play starts it from)
  const bufferedAt = (t) => {
    if (String(audioEl.getAttribute('src') || '').startsWith('blob:')) return true;
    if (bufferedHasRange(t, t, 0.05, 0.05)) return true;
    const dur = audioEl.duration;
    return Number.isFinite(dur) && dur > 0 && t <= dur + 0.05 && bufferedHasRange(t, bufferedEndTarget(dur), 0.05, 0);
  };
  const browserSeek = (t) => { const r = state.restoredAt; if (r && r.it === state.browserQueue[state.browserIndex]) r.pos = t; const g = state.browserRetry; if (g && g.it === state.browserQueue[state.browserIndex]) { if (g.gaveUp) g.gaveUp.at = t; if (g.asking) g.asking.at = t; } const m = cancelPickUp(); const up = m && state.browserQueue[state.browserIndex] === m.it && !(state.natOn && nat.held); if (up) { if (!String(m.src || '').startsWith('blob:') && activeBlobUrl) releaseActiveBlob(); audio.src = m.src; applyPodcastSpeed(m.it); } else if (!state.natOn && !state.ytOn && !bufferedAt(t)) clearPreload(); audio.currentTime = t; if (state.natOn) { const cur = state.browserQueue[state.browserIndex]; if (podSeekPending === cur) podSeekPending = null; if (cur && cur.ep_id && podReady()) reportPodcastProgress(cur, browserTime() * 1000, true, false); } if (up) audio.play().catch(() => {}); };
  // Play on a song whose stream broke off opens it again where it was: at once when its pick-up is
  // still due (before, Play went on and the pick-up opened it a second time 1.5 s later), and when
  // the pick-up is off or used (a Pause or a failed Move in the wait: before, Play went on with the
  // broken stream, silent while the bar said playing). (A song that never opened, error 4, is the
  // start's own retry while that is due: Play does not open it a second time. Once the start and
  // its retry have both failed, "can't play here", a Play is the listener's own new try.)
  // (`press`: the bar's Play pressed, so a song started again here takes its spinner; Move here, none)
  const browserResume = (press = false) => {
    const i = state.browserIndex; const it = state.browserQueue[i];
    if (it && ytStreamHere() && ytOf(it.uri) && !ytEnabledHere()) {
      const m = cancelPickUp();
      browserPlay(i, state.restoredAt?.it === it ? state.restoredAt.pos : m?.it === it ? m.at : 0, press);
      return;
    }
    const m = cancelPickUp();
    // A song brought back after a reload whose file didn't open (the node busy just then): Play
    // starts it where it was left, with the start's own retry and message (before, Play did
    // nothing and said nothing: no start had run, so there was no retry to wait for)
    const r = state.restoredAt;
    if (it && r && r.it === it && audio.readyState < 1) {
      if (audio.error) { it.moved = true; browserPlay(i, r.pos, press); return; }
      applyPodcastSpeed(it);
      // (its file still opening: if the open then fails, this Play becomes that start, from the
      // place held then; before, it went quiet and only a second Play said anything)
      const pSeq = browserPauseSeq;
      audio.play().catch((e) => { const h = state.restoredAt; if (e.name !== 'NotSupportedError' || browserPauseSeq !== pSeq || !h || h.it !== it || state.browserQueue[state.browserIndex] !== it) return; it.moved = true; browserPlay(state.browserIndex, h.pos, press); });
      return;
    }
    // A song whose failed start is still asking why, or that couldn't play here, its retry used
    // too: Play stops the question (or tries again) from where that start was
    const g = state.browserRetry;
    if (it && g && g.it === it && g.asking) { const at = g.asking.at; g.asking.stopped = true; g.asking.ac.abort(); g.asking = null; it.moved = true; browserPlay(i, at, press); return; }
    if (it && g && g.it === it && g.gaveUp && audio.error && audio.error.code === 4) { const at = g.gaveUp.at; g.gaveUp = null; it.moved = true; browserPlay(i, at, press); return; }
    // A prepared blob that could not decode while paused mid-open leaves activeBlobUrl + audio.error: fall back to HTTP cleanly.
    if (it && activeBlobUrl && audio.error) { it.moved = true; browserPlay(i, audio.currentTime || 0, press); return; }
    const at = m && m.it === it ? m.at : audio.error && audio.error.code !== 4 ? audio.currentTime : null;
    if (it && at != null) { it.moved = true; browserPlay(i, at, press); return; }
    if (it && !state.natOn && !state.ytOn && !audioEl.getAttribute('src')) { it.moved = true; browserPlay(i, audio.currentTime || 0, press); return; }
    applyPodcastSpeed(it);
    const pSeq = browserPauseSeq;
    audio.play().catch((e) => {
      if (e && e.name === 'NotSupportedError' && browserPauseSeq === pSeq && activeBlobUrl && state.browserQueue[state.browserIndex] === it) {
        it.moved = true;
        browserPlay(state.browserIndex, audio.currentTime || 0, press);
      }
    });
  };
  // For tests (tools/ui-youtube.js, ui-safari-playback.js): queue items in the current zone, read/inspect browser engine
  window.pmPlayer = { play: (items) => playSourceItems(items, true), now: () => ({ youtube: !!state.ytOn, index: state.browserIndex, paused: audio.paused, time: audio.currentTime, src: audio.src }), queue: () => state.browserQueue };
  audio.addEventListener('timeupdate', () => { nativeAhead(); mediaSessionPosition(false); maybePreloadNext(); if (isBrowser()) renderBar(); });
  const ytRefusal = (it, why) => !!(it && ytOf(it.uri) && /(?:^|:\s*)YouTube refused\b/i.test(String(why || '')));
  // A song that didn't start in the app (the node busy, the link down): once more after 2 s, as
  // for <audio>, then said; a YouTube refusal says so and moves on with the queue
  const nativeRetry = (i, why, at = 0, mid = null) => {
    const it = state.browserQueue[i]; if (!it) return;
    if (elsewhereRefusal(why)) {
      const isMid = mid != null ? mid : (!state.starting || state.starting.zone !== BROWSER || at > 0);
      state.startError = { zone: BROWSER, ...(isMid ? { title: 'Stopped' } : {}), msg: why, at: Date.now() };
      toast(`\u201c${itemName(it)}\u201d: ${why}.`, 'error');
      setTimeout(renderBar, 10500);
      return;
    }
    if (ytRefusal(it, why)) {
      toast(`\u201c${itemName(it)}\u201d: ${why}.`, 'error');
      if (state.browserIndex === i && state.browserQueue[i] === it && i + 1 < state.browserQueue.length) browserPlay(i + 1);
      return;
    }
    if (state.natOn && nat.held) { toast(`“${itemName(it)}” did not start: ${why}.`); return; } // paused meanwhile: the next play opens it
    // (counted per song: another song at the same place in a new queue gets its own retry)
    state.nativeRetry = state.nativeRetry && state.nativeRetry.it === it ? state.nativeRetry : { it, n: 0 };
    // (the retry is the same play: not counted again; nor run when another song is on by then)
    if (state.nativeRetry.n < 1 && state.browserIndex === i) { state.nativeRetry.n++; toast(`“${itemName(it)}” did not start: ${why}. Trying again…`); setTimeout(() => { if (state.browserIndex !== i || state.browserQueue[i] !== it || (state.natOn && nat.held)) return; it.moved = true; browserPlay(i, at); }, 2000); return; }
    toast(`“${itemName(it)}” can't play here: ${why}.`, 'error');
  };
  nat.addEventListener('nativefailed', (e) => {
    const d = (e && e.detail) || {};
    const why = (typeof d === 'string' ? d : d.why) || 'it did not start';
    if (!state.natOn || state.browserIndex < 0) return;
    const at = d.at || 0;
    const isMid = d.mid != null ? !!d.mid : at > 0;
    if (state.starting && state.starting.zone === BROWSER && !state.starting.reads) startFail(why, true);
    nativeRetry(state.browserIndex, why, at, isMid);
    renderBar();
  });
  // Opened, then found unplayable by the app (the song handed ahead): the page plays it itself
  nat.addEventListener('nativerefused', () => { const i = state.browserIndex; const it = state.browserQueue[i]; if (!it || !state.natOn) return; it.nativeNo = true; browserPlay(i); });
  // The Zones page's card for this device is drawn again too: it says playing or paused, and why
  // the app's player paused (its USB DAC went away), as the bar does (it was drawn again only when
  // a node's zone changed). (One redraw for a burst: a song's end and the next one's start.)
  let hereCardT = null;
  // (a card's Play, Next, Previous or Mute that had the focus has it again in the new drawing)
  const hereCardAgain = () => {
    clearTimeout(hereCardT);
    hereCardT = setTimeout(async () => {
      if (state.view !== 'zones') return;
      const a = document.activeElement; const card = a && a.dataset && (a.dataset.zt || a.dataset.volmute != null) && a.closest('#main [data-zcard]');
      const was = card ? [card.dataset.zcard, a.dataset.zt ? `[data-zt="${a.dataset.zt}"]` : '[data-volmute]'] : null;
      await render();
      const now = document.activeElement;
      if (was && state.view === 'zones' && (!now || now === document.body)) { const b = $$('#main [data-zcard]').find((c) => c.dataset.zcard === was[0]); const t = b && $(was[1], b); if (t) t.focus(); }
    }, 150);
  };
  audio.addEventListener('play', () => { renderBar(); hereCardAgain(); });
  audio.addEventListener('pause', () => { renderBar(); hereCardAgain(); });
  // Back on screen after Android stopped the app's audio in the background (its player service
  // gone, as the background probe's part C does on API 37): the element still says it plays, but
  // its time stands still and nothing sounds. A pause and play starts it again; a stream that is
  // only buffering (no data yet) is left to arrive.
  // (the in-app player's own element, whichever zone the page shows; cancelled if the app goes
  // out of sight again, or the listener seeks or pauses meanwhile)
  let stallCheck = null;
  const checkStall = () => {
    clearTimeout(stallCheck); stallCheck = null;
    if (document.visibilityState !== 'visible' || !audioEl.getAttribute('src') || state.ytOn || audioEl.paused || audioEl.ended) return;
    const t0 = audioEl.currentTime;
    stallCheck = setTimeout(() => {
      stallCheck = null;
      if (document.visibilityState === 'visible' && audioEl.getAttribute('src') && !state.ytOn && !audioEl.paused && !audioEl.ended && !audioEl.seeking && audioEl.currentTime === t0 && audioEl.readyState >= 2) {
        audioEl.pause(); audioEl.play().catch(() => {});
      }
    }, 2000);
  };
  // Back on screen: the page's own signal, and the app's (its WebView doesn't always say)
  document.addEventListener('visibilitychange', () => (document.visibilityState === 'visible' ? checkStall() : (clearTimeout(stallCheck), stallCheck = null)));
  window.addEventListener('pmdesktop:resumed', checkStall);
  window.addEventListener('pmdesktop:suspended', () => { clearTimeout(stallCheck); stallCheck = null; });

  const trackAskGen = new WeakMap();
  const trackCacheGen = new Map();
  const trackRead = (id) => !state.tracksOld.has('track:' + id) && state.trackCache.get('track:' + id);
  const rememberTracks = (tracks, gen) => {
    const curGen = state.libGen || 0;
    for (const t of tracks || []) if (t && t.id != null) {
      if (!trackAskGen.has(t)) trackAskGen.set(t, gen ?? curGen);
      const g = gen ?? trackAskGen.get(t);
      const k = 'track:' + t.id;
      const prevG = trackCacheGen.get(k);
      if (g === curGen) { state.trackCache.set(k, t); trackCacheGen.set(k, g); state.tracksOld.delete(k); }
      else if (!state.trackCache.has(k) || (state.tracksOld.has(k) && (prevG == null || g >= prevG))) { state.trackCache.set(k, t); trackCacheGen.set(k, g); state.tracksOld.add(k); }
    }
  };
  // A node zone's new queue with a mode, in one call: the items in their order, shuffle on or off
  // (on: a random song first, the rest shuffled after it; the node keeps the order for shuffle off);
  // the zone's repeat and radio stay
  const loadZoneQueue = async (items, shuffle, o = {}) => {
    const gen = o.gen ?? navGen;
    const zid = zoneOf(o);
    if (!needZone(zid, { play: true, gen, ref: o.ref })) return false;
    const index = shuffle ? Math.floor(Math.random() * items.length) : 0;
    const wait = startWait('play', zid, items[index].title || '', true, true);
    const mine = o.mode || askMode(shufflePending, zid, shuffle);
    try {
      await zoneOp(zid, async (t) => {
        // (the zone's repeat and radio, and the song this replaces, as they are when the load goes)
        startSending(wait, zid);
        const z = state.zones[zid] || {}; const ev0 = evOf(zid);
        const resumeMs = items[index] && items[index].resume_ms > 5000 ? Math.round(items[index].resume_ms) : 0;
        const loadItems = items.map((it) => {
          const rms = it && it.resume_ms > 5000 ? Math.round(it.resume_ms) : 0;
          if (rms) return { ...it, resume_ms: rms };
          const { resume_ms: _, ...rest } = it || {};
          return rest;
        });
        const st = await api('POST', `/zones/${encodeURIComponent(zid)}/load`, { items: loadItems, index, ...(resumeMs ? { position_ms: resumeMs } : {}), transport: 'playing', shuffle, repeat: z.repeat || 'off', radio: !!z.radio }, { signal: t.signal });
        applyAnswer(st, ev0);
      }, o.turn);
      startSent(wait); refreshQueue(); return true;
    } catch (e) { startFail(e.message, false, wait); return false; } finally { if (!o.mode) doneMode(shufflePending, zid, mine); }
  };
  // A page's Play and Shuffle (`o.shuffle` false or true) load the queue in its order with that mode:
  // Shuffle starts on a random song. Without it a new queue keeps the zone's mode (shuffled after its
  // first song when on). (true once it is in, false when it failed and said so: Start radio then
  // turns no radio on)
  const playTracks = async (tracks, replace = true, at = 'end', o = {}) => {
    const gen = o.gen ?? navGen;
    tracks = (tracks || []).filter((t) => t && t.id != null);
    // (a Play whose songs were read and came back empty, an album removed since its page was drawn: it says so,
    // also because an earlier Play's own message is no longer said once this one was pressed)
    if (!tracks.length) { if (replace && o.ask && !overtaken(o.ask)) toast('None of these songs is in the library any more', 'error'); return false; }
    rememberTracks(tracks, o.libGen);
    const zid = zoneOf(o);
    if (!onBrowser(o) && !needZone(zid, { play: true, gen, ref: o.ref })) return false;
    // (a new queue on This browser whose songs came late, fetched or read after its press (a shared
    // collection's, Shuffle my music's, a collection's from the list): This browser's changes don't
    // wait for each other, so one asked since that press, an album's Play, an add or that Play again,
    // is the last word and these start nothing. An add always goes)
    { const z = onBrowser(o) ? BROWSER : zid; const a = ownAsk(o, z); if (replace && a && z === BROWSER && !lastAsked(BROWSER, a)) return false; if (!a) askQueue(z, !replace); }
    if (onBrowser(o)) {
      const items = tracks.map((t) => ({ id: t.id, uri: 'track:' + t.id, track_id: t.id, title: t.title, artist: artists(t), artists: t.artists, album: t.album ? t.album.title : '', album_id: libAlbumPage(t), duration_ms: t.duration_ms }));
      if (replace) browserLoad(items, o.shuffle);
      else if (at === 'next') { state.browserQueue.splice(state.browserIndex + 1, 0, ...items); markBrowserQueue(); clearPreload(); maybePreloadNext(); }
      else browserAppend(items);
      if (!replace && !o.quiet) toast(items.length === 1 ? (at === 'next' ? 'Playing next' : 'Added to queue') : `${countOf(items.length, 'songs')} added`);
      if (state.view === 'queue') render();
      return true;
    }
    if (replace && o.shuffle !== undefined) return loadZoneQueue(tracks.map((t) => ({ uri: `track:${t.id}`, title: t.title || null, artist: artists(t) || null, album: t.album ? t.album.title : null, album_id: libAlbumPage(t), duration_ms: t.duration_ms || null })), o.shuffle, { ...o, gen });
    const wait = replace ? startWait('play', zid, tracks[0].title, true, true) : null;
    try {
      await zoneOp(zid, (t) => { if (replace) startSending(wait, zid); return api('POST', `/zones/${encodeURIComponent(zid)}/queue`, { track_ids: tracks.map((t) => t.id), replace, play: replace, at }, { signal: t.signal }); }, o.turn);
      if (replace) startSent(wait);
      if (!replace && !o.quiet) toast(tracks.length === 1 ? (at === 'next' ? 'Playing next' : 'Added to queue') : `${countOf(tracks.length, 'songs')} added`);
      refreshQueue(); return true;
    } catch (e) { if (replace) startFail(e.message, false, wait); else toast(e.message, 'error'); return false; }
  };
  // Up to 200 of the library's songs (albums or not: untagged files have none), shuffled, on zone
  // `zid` (default the zone in use): Get started's Shuffle my music, and an empty queue's Play. The
  // zone is the one asked for when it was offered, in its turn: a card on Zones that is not the zone
  // in use, or a switch of zone while the songs are read, can't replace another zone's queue
  // (pressed again while one for the same zone is on its way and still the last change asked for that
  // zone, from the note, Get started or anywhere else: nothing, its songs are coming; before, a node
  // zone's second one replaced the first's. With a change asked after it, an album's Play say, the
  // new press is the last word and goes in its turn, as that Play did. This browser's also waits for
  // any other start of its own on its way that is still the last change asked there, a shared
  // collection's songs still read say. There a song's Play starts at once, with no turn: a start (its
  // own shuffle too) that such a Play has overtaken will start nothing, so the press goes in its turn
  // (before, it was dropped and said the songs were on their way). Either way the dropped press says
  // the songs are on their way; before, it said nothing)
  const shuffling = new Map(); // (zone → the zone's last change asked when its shuffle was)
  // (offered with a library that has songs, and not offline: the downloads have no list of the
  // library's songs to shuffle)
  // The node's library has songs (GET /info's count; undefined counts as none)
  const hasSongs = () => !!(state.info && state.info.library && state.info.library.tracks > 0);
  const canShuffleMine = () => !isOffline() && hasSongs();
  const shuffleMyMusic = (zid = state.zone) => {
    const gen = navGen;
    if (zid !== BROWSER && !needZone(zid, { play: true, gen })) return Promise.resolve();
    if (zid === BROWSER ? startComing(BROWSER) : (shuffling.has(zid) && shuffling.get(zid) === zoneOps.get(zid))) { toast(`Songs are on their way${onZoneWords(zid)}`); return Promise.resolve(); }
    // (This browser still busy with a start a song's or album's Play overtook, its songs still read:
    // this shuffle waits until those reads end (a minute at most), so the bar says "Starting on…" from the
    // press until it plays or gives up; before, nothing showed meanwhile. `reads`: the song playing
    // meanwhile moving on or pausing doesn't end it, until the shuffle's songs go in)
    const wait = zid === BROWSER && zoneBusy.get(BROWSER) ? startWait('play', BROWSER, '', true, true) : null;
    if (wait) state.starting.reads = true;
    const mineWait = () => wait && state.starting && state.starting.at === wait ? state.starting : null;
    const ask = askQueue(zid);
    const run = zoneOp(zid, async (turn) => {
      try {
        const libGen = state.libGen || 0;
        const r = await api('GET', '/library/tracks?limit=200', undefined, { signal: turn.signal });
        { const s = mineWait(); if (s) s.reads = false; }
        // (no songs, or something asked there since: no shuffle starts, the wait ends)
        if (!(await playTracks(r.tracks, true, 'end', { shuffle: true, turn, ask, gen, libGen })) && mineWait()) startDone();
      } catch (e) { if (mineWait()) startFail(e.message, true, wait); throw e; }
    }, undefined, ask);
    const mine = zoneOps.get(zid); shuffling.set(zid, mine);
    return run.finally(() => { if (shuffling.get(zid) === mine) shuffling.delete(zid); });
  };
  // Play, Previous or Next with nothing in the queue and nothing playing says so (before, nothing
  // happened at all) and offers the library shuffled when there is one (not offline: the
  // downloads have no list of the library's songs to shuffle)
  // (on zone `zid`, the one whose Play was pressed: named whenever there is more than one place to
  // play, so the note still says which zone after a switch, and This browser's card says so too)
  const onZoneWords = (zid) => { const name = zid === BROWSER ? hereName() : (state.zones[zid] || {}).name; return name && zoneList().length > 1 ? ` on ${name}` : ''; };
  // The note's Shuffle my music and the empty Queue page's look again when pressed: songs queued
  // meanwhile (here or from another device) are not replaced by the shuffle
  const shuffleIfEmpty = (zid) => (queueEmpty(zid) ? shuffleMyMusic(zid) : toast(`The queue has songs now${onZoneWords(zid)}: press Play`));
  const emptyQueue = (zid = state.zone) => {
    if (isOffline()) toast('The queue is empty: play one of your downloads');
    // (the note stays a while)
    else if (canShuffleMine()) toast(`The queue is empty${onZoneWords(zid)}`, '', { label: 'Shuffle my music', run: () => shuffleIfEmpty(zid) });
    else toast('The queue is empty: search for something to play');
  };
  // A node zone stopped, with nothing in its queue and nothing playing (the node would only answer
  // "queue is empty"; a playing or paused one still takes Pause). For the zone in use, its queue as
  // fetched must say empty too, should its event be late; with no queue fetched for it yet (just
  // switched to, or another zone's kept while This browser was in use) Play goes to the node, so a
  // false "empty" can't offer a shuffle that replaces songs it has.
  // A queue change of this app's still on its way (Add to queue on an empty zone) counts as songs.
  const zoneEmpty = (z) => !!z && z.transport === 'stopped' && !z.now_playing && !hasQueue(z) && !zoneBusy.get(z.id) && (z.id !== state.zone || (z.id === state.queueZone && !(state.queue || []).length));
  // (a zone gone meanwhile: the shuffle goes, and the node says it is gone)
  const queueEmpty = (zid) => (zid === BROWSER ? !state.browserQueue.length : !state.zones[zid] || zoneEmpty(state.zones[zid]));
  // This browser's own player: the bar's buttons (in This browser) and the keyboard's or lock
  // screen's media keys (whichever zone is in use) take the same steps
  const browserStep = (action) => {
    const steps = ['toggle', 'play', 'next', 'previous'].includes(action.action);
    // (only Play/Pause is the press that starts its song: a Next, Previous or queue tap, also a media
    // key's, starts none, so a Play or Pause pressed just before puts no spinner on the song it starts)
    if (action.action !== 'toggle') state.startAnchor = null;
    // (with Shuffle my music still reading the library, nothing: its songs are on their way)
    if (steps && !state.browserQueue.length) { if (!zoneBusy.get(BROWSER)) emptyQueue(BROWSER); return; }
    if (action.action === 'play' || (action.action === 'toggle' && audio.paused)) startedNow();
    // Right after a reload the saved song and place come back when the node's events connect. A
    // press before that (or with the node out of reach) goes on from them: Play plays the saved
    // song from where it was, Next and Previous move from it (before, all three started song 1,
    // and the saver then kept that). (Already counted when it first started: no second play.)
    const at = ['toggle', 'next', 'previous'].includes(action.action) && state.browserIndex < 0 ? savedBrowserAt() : null;
    if (at) {
      const i = action.action === 'next' ? at.index + 1 : action.action === 'previous' && at.pos <= 3 ? Math.max(0, at.index - 1) : at.index;
      if (i === at.index) state.browserQueue[i].moved = true;
      browserPlay(i, action.action === 'toggle' ? at.pos : 0, action.action === 'toggle'); renderBar(); if (!$('#nowplaying').hidden) renderNowPlaying(); return;
    }
    // Songs queued while nothing played (Add to queue, Play next): Play starts the queue at its
    // first song (before, it played nothing and showed Pause)
    if (action.action === 'toggle' && !state.browserQueue[state.browserIndex]) { browserPlay(0, 0, true); if (!$('#nowplaying').hidden) renderNowPlaying(); return; }
    if (action.action === 'toggle') { if (audio.paused) browserResume(true); else browserPause(); }
    else if (action.action === 'next') browserPlay(state.browserIndex + 1);
    else if (action.action === 'previous') { if (browserTime() > 3) browserSeek(0); else browserPlay(Math.max(0, state.browserIndex - 1)); }
    else if (action.action === 'seek') browserSeek(action.position_ms / 1000);
    else if (action.action === 'play' && action.index != null) browserPlay(action.index);
    renderBar();
    if (!$('#nowplaying').hidden) renderNowPlaying();
  };
  const transportAsk = new Map(); let toggleAsks = 0; let ranHere = 0;
  const transport = async (action) => {
    const steps = ['toggle', 'play', 'next', 'previous'].includes(action.action);
    // (the same on a node's zone: see browserStep)
    if (action.action !== 'toggle') state.startAnchor = null;
    const shownZone = state.zone || (appPlatform() || !phoneRemoteMode() ? BROWSER : '');
    const shownZoneName = !state.zonesSeen && !state.zonePicked && barKept().zone ? barKept().zone : null;
    const playerEl = $('.player');
    const shownStale = !!(playerEl && playerEl.dataset.stale === '1');
    const shownToggle = $('#toggle');
    const shownLabel = action.action === 'toggle' ? (action.shown || (shownStale && shownToggle ? shownToggle.getAttribute('aria-label') : null)) : null;
    const shownAction = shownLabel === 'Pause' ? 'pause' : shownLabel === 'Play' ? 'play' : null;
    // (the app is a player of its own: with no speaker ever picked it plays at once, before the node's rooms are in)
    const appOwnDefault = !!(appPlatform() && isBrowser() && !state.zoneChoice.gone && !state.alongPending && (!shownZoneName || isHereLabel(shownZoneName)));
    if ((!state.zonesSeen || (state.alongPending && !currentZone())) && !isOffline() && !phoneMode() && !appOwnDefault && !action.here && !(isBrowser() && state.zoneChoice.browserPicked)) {
      // (Space pressed again while this waits: only the last one counts, or the second would pause what the first starts)
      const nth = action.action === 'toggle' ? ++toggleAsks : 0;
      const ran = ranHere;
      const ok = await state.whenZonesReady(5000);
      if (state.alongPending && state.alongPending.done) await Promise.race([state.alongPending.done, new Promise((r) => setTimeout(r, 5000))]);
      if ((nth && nth !== toggleAsks) || (shownZone === BROWSER && ran !== ranHere)) return;
      if (!state.alongPending) ensureZone();
      if (!ok) { toast('Still connecting to the node. Try again in a moment.'); return; }
      const nowZ = currentZone();
      const changed = state.zone !== shownZone || (shownZoneName && (!nowZ || nowZ.name !== shownZoneName));
      if (nowZ && changed) { renderBar(); toast('That zone changed while reconnecting — press again'); return; }
      if (changed) renderBar();
    } else if (steps && isBrowser()) ranHere++; // (runs here at once: older presses for This browser that still wait are dropped)
    const curZ = currentZone();
    if (curZ && !(shownStale && isBrowser()) && ((shownAction === 'pause' && curZ.transport !== 'playing') || (shownAction === 'play' && curZ.transport === 'playing'))) {
      renderBar();
      if (!$('#nowplaying').hidden) npStale();
      return;
    }
    if (isBrowser()) { browserStep(action); return; }
    if (!needZone(state.zone)) return;
    const zid = state.zone;
    const zt = state.zones[zid];
    if (steps && zoneEmpty(zt)) { emptyQueue(); return; }
    // The button says what it does: pause while it shows pause. A toggle pressed twice, or
    // pressed while the shown state was behind, played again instead of pausing
    const prevTransport = zt.transport;
    const prevPos = zt.now_playing ? zt.now_playing.position_ms : null;
    let optimisticPlay = false;
    if (action.action === 'toggle') {
      const nextAction = shownAction || (zt.transport === 'playing' ? 'pause' : 'play');
      action = { action: nextAction };
      if (nextAction === 'pause' || (zt.now_playing && prevTransport === 'paused')) {
        const existingPend = state.pendingTransport && state.pendingTransport.get(zid);
        zt.transport = nextAction === 'pause' ? 'paused' : 'playing';
        optimisticPlay = true;
        if (!state.pendingTransport) state.pendingTransport = new Map();
        state.pendingTransport.set(zid, { wanted: zt.transport, real: existingPend ? existingPend.real : prevTransport });
        if (state.starting && state.starting.zone === zid) startDone(true);
        if (state.bumpZonesSeq) state.bumpZonesSeq();
        renderBar();
        if (!$('#nowplaying').hidden) renderNowPlaying();
        if (state.view === 'zones') render();
      }
    } else if (action.action === 'seek' && zt.now_playing && action.position_ms != null) {
      zt.now_playing.position_ms = action.position_ms;
      if (state.bumpZonesSeq) state.bumpZonesSeq();
      renderBar();
    }
    if (action.action === 'play' || stepStarts(zid, action.action)) startedNow();
    if (action.action === 'play' && !optimisticPlay && zt.queue && zt.queue.length) startWait('play', zid, zt.now_playing ? zt.now_playing.item.title || '' : '');
    const ev0 = evOf(zid);
    const seq0 = (transportAsk.get(zid) || 0) + 1;
    transportAsk.set(zid, seq0);
    try {
      const st = await api('POST', `/zones/${zid}/transport`, action, { repeat: action.action === 'next' || action.action === 'previous' });
      const pend = state.pendingTransport && state.pendingTransport.get(zid);
      if (transportAsk.get(zid) === seq0 && state.pendingTransport) state.pendingTransport.delete(zid);
      else if (pend && st && st.id === zid) pend.real = st.transport; // (what a later press that fails goes back to)
      if (state.bumpZonesSeq) state.bumpZonesSeq();
      const prevZ = state.zones[zid];
      if (transportAsk.get(zid) === seq0) {
        if (evOf(zid) === ev0) applyAnswer(st, ev0);
        else if (pend && state.zones[zid]) state.zones[zid].transport = (st && st.id === zid) ? st.transport : pend.real;
      }
      if (st && st.id) checkZoneStart(prevZ, st);
      renderBar();
      if (action.action === 'next' || action.action === 'previous') refreshQueue(false);
      if (!$('#nowplaying').hidden) renderNowPlaying();
      if (state.view === 'zones') render();
    } catch (e) {
      const pend = state.pendingTransport && state.pendingTransport.get(zid);
      if (transportAsk.get(zid) === seq0) {
        if (state.pendingTransport) state.pendingTransport.delete(zid);
        const liveZ = state.zones[zid];
        if (liveZ) {
          if (pend) liveZ.transport = pend.real;
          else if (optimisticPlay && evOf(zid) === ev0) liveZ.transport = prevTransport;
          if (action.action === 'seek' && prevPos != null && liveZ.now_playing && evOf(zid) === ev0) liveZ.now_playing.position_ms = prevPos;
          renderBar(); if (!$('#nowplaying').hidden) renderNowPlaying(); if (state.view === 'zones') render();
        }
      }
      // (Play pressed on an empty queue while a station or a page's Play is still on its way to the
      // zone: the node has no queue yet and says so; that start's own wait goes on and says how it went)
      if (action.action === 'play' && zoneBusy.get(zt.id) && !(zt.queue && zt.queue.length)) return;
      if (state.starting && state.starting.zone === zt.id) startFail(e.message, true); toast(e.message, 'error');
    }
  };
  const playStation = async (st) => {
    if (isBrowser()) {
      if (phoneMode()) {
        const radioUri = `radio:track:u-${b64u(st.url)}`;
        askQueue(BROWSER);
        browserLoad([{ id: Date.now(), uri: radioUri, stream: streamUrlFor(radioUri) || st.url, title: st.name, artist: [st.country, (st.tags || []).slice(0, 3).join(', ')].filter(Boolean).join(' · '), album: 'Internet radio', duration_ms: 0, image: st.favicon || null }], undefined, 0);
        toast(`Tuning to ${st.name}`); return;
      }
      if (location.protocol === 'https:' && /^http:\/\//i.test(st.url)) { toast(`This page is served over HTTPS, so ${hereName().toLowerCase()} will not play an http:// stream. Pick a node zone, or a station with an https stream.`, 'error'); return; }
      askQueue(BROWSER);
      browserLoad([{ id: Date.now(), uri: st.url, stream: st.url, title: st.name, artist: [st.country, (st.tags || []).slice(0, 3).join(', ')].filter(Boolean).join(' · '), album: 'Internet radio', duration_ms: 0 }], undefined, 0);
      toast(`Tuning to ${st.name}`); return;
    }
    // (in the zone's turn, like a page's Play: while it is on its way the zone's Play doesn't take the
    // queue for empty and offer a shuffle, and it goes after the zone's changes asked before it)
    const zid = state.zone;
    if (!needZone(zid, { play: true })) return;
    askQueue(zid);
    const wait = startWait('play', zid, st.name, true, true);
    try { await zoneOp(zid, (t) => { startSending(wait, zid); return api('POST', '/radio/play', { zone: zid, station: st }, { signal: t.signal }); }); startSent(wait); toast(`Tuning to ${st.name}`); refreshQueue(); } catch (e) { startFail(e.message, true, wait); toast(e.message, 'error'); }
  };
  const albumSongItem = (t) => ({ track_id: t.id, title: t.title, artist: artists(t), artists: t.artists, album: t.album && t.album.title, album_id: libAlbumPage(t), duration_ms: t.duration_ms });
  const readCollectionAlbums = async (d, signal, read = () => {}, libGen = state.libGen || 0, entries = d && d.entries) => {
    const albums = new Map();
    const ids = [...new Set((entries || []).filter((e) => e && e.kind === 'album' && e.album && e.album.id != null).map((e) => e.album.id))];
    const opts = signal ? { signal } : undefined;
    await Promise.all(ids.map(async (aid) => {
      try { albums.set(aid, (await api('GET', `/library/albums/${aid}/tracks`, undefined, opts)).tracks || []); }
      catch (e) { if (!e || e.status !== 404 || (signal && signal.aborted)) throw e; albums.set(aid, []); }
      read();
    }));
    albums.forEach((ts) => rememberTracks(ts, libGen));
    return albums;
  };
  // A listener's own collection as what this library has of it, in its order: a song as itself, a
  // library album as its songs (as the node's Play on a zone queues it); `out` counts the items
  // with nothing here. Where songs play from is the owner's: no play-from for a listener.
  const listenerSongs = async (d, signal, read = () => {}, libGen = state.libGen || 0) => {
    const albums = await readCollectionAlbums(d, signal, read, libGen);
    rememberTracks(d.tracks, libGen);
    let out = 0;
    const songs = d.playlist.items.flatMap((it, k) => {
      const t = d.tracks[k]; const e = d.entries && d.entries[k];
      const here = t ? [t] : e && e.kind === 'album' && e.album ? albums.get(e.album.id) || [] : [];
      if (!here.length) out += 1;
      return here.map(albumSongItem);
    });
    return { songs, out };
  };

  // What is left out of a collection's Play, in words: `from`, for each song, the service it plays from
  // (null: from none of yours)
  const elsewhereWords = (from) => {
    const n = new Map();
    for (const p of from) { const name = p ? `${SERVICE_NAMES[p.service] || srcName(p.service)}${p.mode === 'connect' ? ' Connect' : ''}` : ''; n.set(name, (n.get(name) || 0) + 1); }
    return [...n].map(([name, k]) => `${countOf(k, 'songs')} ${k === 1 ? 'plays' : 'play'} ${name ? `only through ${name}` : 'nowhere you are connected'}`).join('; ');
  };
  let findingAsk = null;
  const playPlaylist = async (id) => {
    const title = (state.playlists.find((x) => x.id === id) || {}).name || (state.view === 'playlist' && state.viewArg === id ? state.itemTitle : '') || '';
    if (isBrowser()) {
      if (isListener()) {
        await readAndPlay(title, async (signal, ask, read, libGen) => {
          const d = await api('GET', `/playlists/${encodeURIComponent(id)}`, undefined, signal ? { signal } : {});
          read(); return listenerSongs(d, signal, read, libGen);
        }, async ({ songs, out }, ask, turn) => {
          if (!songs.length) return toast('None of its songs is in this library', 'error');
          if (out > 0) toast(`${countOf(out, 'items')} not in this library; left out of ${hereName().toLowerCase()}'s queue`);
          return playSongs(songs, 0, 'replace', undefined, undefined, undefined, { shuffle: false, ask, ...(turn ? { turn } : {}) });
        });
        return;
      }
      // The list's Play shortcut uses the same resolved sources as the detail
      // page: d.tracks alone omits all service-only entries. Only a library song or a
      // stream plays here: a pick with neither (Spotify Connect plays on Spotify's own
      // devices) has just its canonical page, which is never audio, so it is left out and
      // said so. Every other row keeps its place, duplicates included.
      const finding = 'Finding where these songs play…';
      await readAndPlay(title, async (signal, ask, read, libGen) => {
        let showed = false;
        const slow = setTimeout(() => { if (lastAsked(BROWSER, ask)) { showed = true; findingAsk = ask; toast(finding, 'wait'); } }, 800);
        const opts = signal ? { signal } : undefined;
        try {
          const [d, pf] = await Promise.all([
            api('GET', `/playlists/${encodeURIComponent(id)}`, undefined, opts),
            api('GET', `/playlists/${encodeURIComponent(id)}/play-from`, undefined, opts),
          ]);
          const albums = await readCollectionAlbums(d, signal, read, libGen);
          return [d, pf, albums];
        } finally { clearTimeout(slow); if (showed && (lastAsked(BROWSER, ask) || findingAsk === ask)) { if (findingAsk === ask) findingAsk = null; toastDone(finding); } }
      }, async ([d, pf, albums], ask, turn, gen, libGen) => {
        rememberTracks(d.tracks, libGen); rememberTracks(d.local_tracks, libGen);
        const elsewhere = [];
        let missingAlbums = 0;
        const songs = pf.items.flatMap((r, k) => {
          const e = d.entries && d.entries[k];
          const kind = e && e.kind;
          if (kind === 'link' || kind === 'post') return [];
          if (kind === 'album') {
            if (!e.album || e.album.id == null) return [];
            const ts = albums.get(e.album.id) || [];
            if (!ts.length) missingAlbums += 1;
            return ts.map(albumSongItem);
          }
          if (!r.plays_from) { elsewhere.push(null); return []; }
          const lib = r.plays_from.service === 'library'; const t = lib ? d.tracks[k] : null;
          const song = { uri: r.stream_uri || null, track_id: lib ? (r.track_id ?? (t && t.id)) : null, artists: t ? t.artists : undefined, title: r.title, artist: r.artist, album: r.album, album_id: r.album_id || libAlbumPage(t), duration_ms: r.duration_ms, image: r.image };
          if (song.track_id != null || song.uri) return [song];
          elsewhere.push(r.plays_from); return [];
        });
        const local = (d.local_tracks || []).map(albumSongItem);
        const left = elsewhereWords(elsewhere);
        if (!songs.length && !local.length) return toast(left ? `${left}; nothing here plays ${hereIn()}` : (missingAlbums ? 'None of its songs is in this library' : 'Nothing here plays on your services'), 'error');
        // Say what was omitted before starting: a playback failure must remain the last notice.
        if (left) toast(`${left}; left out of ${hereName().toLowerCase()}'s queue`);
        return playSongs([...songs, ...local], 0, 'replace', undefined, undefined, undefined, { shuffle: false, ask, ...(turn ? { turn } : {}) });
      }, 120);
      return;
    }
    try {
      // Play is in the list's order: shuffle goes off first (Shuffle loads through playSongs); both on
      // the zone in use when pressed
      const zid = state.zone;
      if (!needZone(zid, { play: true })) return;
      // (a later Play on this zone, pressed while this one is sent, is the last word: this one's
      // "Queued …" or failure is not said over it, as a shared collection's Play does)
      const ask = askQueue(zid);
      const wait = startWait('play', zid, title, true, true);
      // (its shuffle off is the zone's pending mode, as a page's Play would be)
      const mine = askMode(shufflePending, zid, false);
      try {
        // (asked whenever the node has the mode, not only when this app sees it on: what the zone's
        // earlier changes left may not be in yet; the node does nothing when it is off already)
        const r = await zoneOp(zid, async (t) => { startSending(wait, zid); if ('shuffle' in (state.zones[zid] || {})) await setZoneShuffle(false, zid, t.signal); return api('POST', `/playlists/${encodeURIComponent(id)}/play`, { zone: zid }, { signal: t.signal }); });
        startSent(wait);
        if (!overtaken(ask)) toast(`Queued ${r.queued} song${r.queued === 1 ? '' : 's'}${r.missing.length ? `; ${r.missing.length} not playable here` : ''}`);
      } catch (e) { startFail(e.message, true, wait); if (!overtaken(ask)) toast(e.message, 'error'); } finally { doneMode(shufflePending, zid, mine); }
    } catch (e) { startFail(e.message, true); toast(e.message, 'error'); }
  };
  // The queue of the zone in use, fetched: only the last one asked counts, and only while its zone
  // is still in use (an older answer, a zone switched from, landing late keeps the newer one). A
  // queue fetched for another zone, or before a time in This browser, no longer counts as this one's.
  let queueAsk = 0, queueDropped = false;
  const invalidateQueueReads = () => { queueAsk += 1; };
  // What the Queue page shows besides which row is the song on. When only the song changes (the next
  // one starts here, the zone moves on), the page is not drawn again: the mark moves to its row, so a
  // focused row button keeps the focus and a drag in progress still lands. Other changes redraw it.
  const queueKey = () => {
    const z = currentZone(); const q = isBrowser() ? state.browserQueue : state.queue;
    return JSON.stringify([state.zone, z ? z.name : '', !!(z && z.radio), isListener(), aiReady(), aiUndoAvailable(state.zone), zoneList().some((o) => o.id !== state.zone), !q.length && canShuffleMine() && queueEmpty(state.zone), q.map((it) => [it.id, it.uri, itemName(it), it.artist, it.reason || '', it.album, it.duration_ms])]);
  };
  const markQueue = () => {
    const z = currentZone(); const at = z ? z.queue_index : null;
    $$('#main .list.queue [data-qrow]').forEach((r) => {
      const i = Number(r.dataset.qrow); const on = at === i;
      if (r.classList.contains('cur') === on) return;
      r.classList.toggle('cur', on);
      if (on) r.setAttribute('aria-current', 'true'); else r.removeAttribute('aria-current');
      const b = $('[data-qi]', r); if (b) b.innerHTML = on ? icon('play') : `<span class="num">${i + 1}</span>`;
    });
  };
  const queueShown = () => { if (state.view !== 'queue') return; if (state.queueKey === queueKey()) markQueue(); else render(); };
  // (ownDraw: the Queue page asks as it is drawn, and draws what this brings itself. A dropped answer
  // gives false when a newer fetch was asked, null when none was: the zone changed meanwhile)
  const refreshQueue = async (rerender = true, ownDraw = false) => {
    const prevQueue = !isBrowser() && state.queueZone === state.zone && !state.queueError ? JSON.stringify(state.queue) : null;
    if (state.queueZone !== state.zone) state.queueZone = null;
    if (!isBrowser()) {
      const zid = state.zone; const ask = ++queueAsk;
      if (!zid || (state.zonesSeen && !state.zones[zid])) {
        state.queue = []; state.queueZone = null; state.queueError = null;
        if (rerender) queueShown();
        if (!$('#nowplaying').hidden && !npHeld() && !$('#npseek[data-dragging], #npvol[data-dragging]', overlay)) renderNowPlaying();
        return true;
      }
      // (a failed fetch shows no songs, but says nothing of the zone's queue: Play still goes to the node)
      let q = null; let failed = null; try { q = await api('GET', `/zones/${zid}/queue`); } catch (e) { failed = e; /* said on the Queue page, not shown as an empty queue */ }
      if (ask !== queueAsk || zid !== state.zone) { queueDropped = true; return ask === queueAsk ? null : false; }
      state.queue = q || []; state.queueZone = q ? zid : null; state.queueError = q ? null : failed;
      // (the Queue page drew what it had when its own, older answer was dropped: drawn again now,
      // unless this answer is the page's own, as it is drawn: that draw has it, a second would take
      // the focus from a row)
      if (queueDropped) { queueDropped = false; if (!ownDraw) rerender = true; }
    }
    if (rerender) queueShown();
    const sameQueue = !rerender && !isBrowser() && prevQueue != null && !state.queueError && state.queueZone === state.zone && JSON.stringify(state.queue) === prevQueue && !state.npNeedsRedraw;
    // (not while the song that went is held a moment, as a queue replace's new one may follow: see holdNpIdle)
    if (!$('#nowplaying').hidden && !sameQueue && !npHeld() && !$('#npseek[data-dragging], #npvol[data-dragging]', overlay)) renderNowPlaying();
    return true;
  };

  // Shuffle and repeat are modes of the zone in use, as in any player: the node's come with its state
  // (on /v1/events, so another open app sees them too); this browser keeps its own next to its queue.
  // Repeat goes off → all → one. Shuffle on plays what comes next in a random order, the current song
  // staying; off puts the queue back in its original order, the current song in its place.
  const REPEATS = ['off', 'all', 'one'];
  // Each zone's states from the node's events, counted: an answer to a request is newer than the
  // zone's state here only when no event for that zone came while it was on its way
  const zoneEvents = new Map();
  const evOf = (id) => zoneEvents.get(id) || 0;
  const countEvent = (id) => zoneEvents.set(id, evOf(id) + 1);
  const applyAnswer = (st, ev0) => { if (st && st.id && state.zones[st.id] && evOf(st.id) === ev0) state.zones[st.id] = st; };
  // One change of a zone's mode or queue at a time from this app, in the order asked (a toggle,
  // a page's Play or Shuffle, a playlist's shuffle off): the last one asked is the node's last word
  const zoneOps = new Map();
  const zoneBusy = new Map(); // (per zone: how many of them are asked and not done yet)
  // (per zone: the queue change each of those turns was asked as, `ask`, when it says: queueAsks; one
  // that doesn't say counts as the last word)
  const turnAsks = new Map();
  const startComing = (zid) => [...(turnAsks.get(zid) || [])].some((a) => !a.zid || lastAsked(zid, a));
  // `fn(turn)` runs when the ones asked before it are done. What it goes on to load (discovery finding
  // songs, the library read for a page's rows) runs inside its turn, given `turn`, rather than waiting
  // on itself. A turn over 60 s is cut: its requests take `turn.signal`, so none of its answers lands
  // here after the ones that follow (the node may still act on one; its next event says)
  const TURN_MS = 60000;
  const zoneOp = (zid, fn, turn, ask) => {
    if (turn && turn.zid === zid && turn.open) return Promise.resolve().then(() => fn(turn));
    const mine = { zid, open: false, signal: null };
    const run = (zoneOps.get(zid) || Promise.resolve()).then(() => {
      const ac = new AbortController(); mine.signal = ac.signal; mine.open = true;
      const why = new Error('The node did not answer in 60 seconds'); ac.signal.why = why; // (older engines pass no reason)
      const t = setTimeout(() => ac.abort(why), TURN_MS);
      return Promise.resolve().then(() => fn(mine)).finally(() => { clearTimeout(t); mine.open = false; });
    });
    zoneBusy.set(zid, (zoneBusy.get(zid) || 0) + 1);
    const asks = turnAsks.get(zid) || new Set(); turnAsks.set(zid, asks); const mark = ask || {}; asks.add(mark);
    const done = () => { const n = zoneBusy.get(zid) - 1; if (n > 0) zoneBusy.set(zid, n); else zoneBusy.delete(zid); asks.delete(mark); };
    run.then(done, done);
    zoneOps.set(zid, run.catch(() => {})); return run;
  };
  // The last change of each zone's queue asked here (a new queue, an add, Play next), by number. A start
  // whose songs come only later (a shared collection's songs read on This browser, Songs' whole library
  // for Play all or Shuffle) goes only if nothing was asked for that zone after its press: an album
  // played, or a song added, while they came is the last word (before, the late songs replaced that
  // queue, and an add was lost). `o.ask`: the press's number, carried into its turn and what it loads
  // (a number is its zone's: one taken for another zone, the zone in use having changed while the songs
  // were fetched, is no number here, and the zone they land on takes its own then: ownAsk. The numbers
  // are one sequence for every zone, so they also tell which came first across zones)
  // (`lastStart`: the last of them, for any zone, that was no add. A Spotify Connect play goes to Spotify's own
  // device, not into a queue: a song added meanwhile doesn't call it off, a newer Play anywhere does,
  // also the bar's or a zone card's Play and a song tapped in the queue: startedNow. Next, Previous and a
  // queue moved to another zone are no Play. One exception, `stepStarts`: Next or Previous on the very speaker
  // that play was asked for, while it isn't playing, starts that speaker's queue, so it calls the play off
  // too. The node starts nothing for Previous past 3 s or on the first song (only back to its start), nor for Next
  // on the last one, unless repeat all goes round or its radio goes on (from a library, TIDAL or Qobuz song, repeat off))
  // (`queueStarts`: each zone's last one that was no add, for `overtaken`: a Play's own words, what it left out say, come
  // only while no newer Play was asked for that zone; an add behind it doesn't call it off. On This browser it does, as in
  // playTracks)
  const queueAsks = new Map(); const queueStarts = new Map(); let lastStart = 0; let lastStartZone = null;
  let askSeq = 0;
  const askQueue = (zid, add = false) => { const n = ++askSeq; queueAsks.set(zid, n); if (!add) { lastStart = n; lastStartZone = zid; queueStarts.set(zid, n); } return { zid, n }; };
  // (browser Clear/Undo only supersedes pending browser playback, never an unrelated node-zone Play such as Spotify Connect)
  const invalidateBrowserPlay = () => { const n = ++askSeq; queueAsks.set(BROWSER, n); queueStarts.set(BROWSER, n); if (lastStartZone === BROWSER) lastStart = n; };
  const startedNow = () => { lastStart = ++askSeq; };
  const stepStarts = (zid, action) => {
    const z = state.zones[zid]; if (!z || zid !== lastStartZone || z.transport === 'playing') return false;
    const q = z.queue || []; const at = z.queue_index; const all = z.repeat === 'all';
    const radio = () => !!z.radio && z.transport === 'paused' && (z.repeat || 'off') === 'off' && /^(track:\d+$|tidal:track:|qobuz:track:)/.test((q[q.length - 1] || {}).uri || '');
    if (action === 'next') return at == null ? q.length > 0 : at + 1 < q.length || all || radio();
    return action === 'previous' && !!z.now_playing && !(z.now_playing.position_ms > 3000) && at != null && (at > 0 || all);
  };
  const lastAsked = (zid, a) => !!a && a.zid === zid && (queueAsks.get(zid) || 0) === a.n;
  const overtaken = (a) => !!a && (a.zid === BROWSER ? !lastAsked(BROWSER, a) : (queueStarts.get(a.zid) || 0) > a.n);
  // (songs pressed on another zone that land on This browser, the zone in use having changed while they
  // were fetched: when This browser was asked anything after that press, they are not the last word
  // there, so they get a number of This browser's that is never the last (n 0) and a new queue of
  // theirs starts nothing; before, they took a fresh number and replaced the later press's queue.
  // Else they keep their press's own number there, so of two such presses still on their way the
  // later one is the last word whichever answers first)
  const ownAsk = (o, zid) => {
    const a = o && o.ask; if (!a) return null;
    if (a.zid === zid) return a;
    if (zid !== BROWSER) return null;
    if ((queueAsks.get(BROWSER) || 0) > a.n) return { zid, n: 0 };
    queueAsks.set(BROWSER, a.n); return { zid, n: a.n };
  };
  // (a press whose songs are fetched first takes its number at once, for the zone in use: an earlier
  // press's songs that come after a later press's are not the last word)
  const pressAsk = () => askQueue(isBrowser() ? BROWSER : state.zone);
  // The zone a change goes to: its turn's when it runs inside one (the zone in use may have changed
  // meanwhile), else the zone in use. `onBrowser(o)` likewise
  const zoneOf = (o) => (o && o.turn ? o.turn.zid : state.zone);
  const onBrowser = (o) => (o && o.turn ? o.turn.zid === BROWSER : isBrowser());
  // The mode a zone was last asked for (a toggle, a page's Play or Shuffle, a playlist's Play), until
  // it is in: a press turns from it, and an older change can't put its own back over a newer press
  const shufflePending = new Map(); const repeatPending = new Map();
  const askMode = (map, zid, value) => { const token = { value }; map.set(zid, token); renderModes(); return token; };
  const doneMode = (map, zid, token) => { if (map.get(zid) === token) { map.delete(zid); renderModes(); } };
  // A page's Play or Shuffle on a node zone: its mode is asked for when its turn is, and goes with the
  // turn to what it loads (the library read, the finding of songs, the load itself)
  // (the press is a change asked for that zone: `ask`, from now)
  const withTurn = (zid, o, fn) => { const gen = o.gen ?? navGen; const ask = ownAsk(o, zid) || askQueue(zid); const mode = o.shuffle !== undefined && !o.mode ? askMode(shufflePending, zid, o.shuffle) : null; return zoneOp(zid, (turn) => fn({ ...o, ask, turn, gen, mode: o.mode || mode }), undefined, ask).finally(() => { if (mode) doneMode(shufflePending, zid, mode); }); };
  const takeTurn = (o0, fn) => {
    const gen = (o0 && o0.gen) ?? navGen;
    const add = !!(o0 && (o0.how === 'next' || o0.how === 'end'));
    const zid = isBrowser() ? BROWSER : state.zone;
    if (zid !== BROWSER && !needZone(zid, { play: true, gen, ref: o0 && o0.ref })) return false;
    const ask = (o0 && o0.ask) || askQueue(zid, add);
    const next = { ...(o0 || {}), ask, gen };
    return zid === BROWSER ? fn({ ...next, turn: hereTurn() }) : withTurn(zid, next, fn);
  };
  const browserRepeat = () => { try { return localStorage.getItem('pm.repeat') || 'off'; } catch { return 'off'; } };
  const zoneRepeat = () => (isBrowser() ? browserRepeat() : (state.zones[state.zone] || {}).repeat || 'off');
  const browserShuffle = () => { try { return localStorage.getItem('pm.shuffle') === 'on'; } catch { return false; } };
  const setBrowserShuffle = (on) => { try { if (on) localStorage.setItem('pm.shuffle', 'on'); else localStorage.removeItem('pm.shuffle'); } catch { /* no storage */ } };
  const zoneShuffle = () => (isBrowser() ? browserShuffle() : !!(state.zones[state.zone] || {}).shuffle);
  // Fisher-Yates on a[from…]
  const shuffleFrom = (a, from = 0) => { for (let k = a.length - 1; k > from; k--) { const j = from + Math.floor(Math.random() * (k - from + 1)); [a[k], a[j]] = [a[j], a[k]]; } return spreadFrom(a, from); };
  // After the random pass: no artist or album twice in a row where another one is near (the
  // node's own shuffle does the same, and weighs plays and skips too)
  const spreadFrom = (a, from = 0) => {
    const same = (x, y) => !!x && x === y;
    const rest = a.slice(from); const out = [];
    while (rest.length) {
      const last = out[out.length - 1];
      let k = last ? rest.slice(0, 8).findIndex((c) => !same(c.artist, last.artist) && !same(c.album, last.album)) : 0;
      if (k < 0) k = 0;
      out.push(rest.splice(k, 1)[0]);
    }
    a.splice(from, a.length - from, ...out);
    return a;
  };
  // This browser's original order while shuffled: each item's `ord`. One added with "Add to queue"
  // ends it (browserAppend); one with no `ord` ("Play next", or put in by hand) follows the item
  // before it in the play order, so "Play next" is next in both orders. Returns the queue in that
  // order (and numbers it again)
  const browserOrder = () => {
    const q = state.browserQueue; let prev = -1;
    q.forEach((it) => { if (typeof it.ord !== 'number') it.ord = prev + 1e-6; prev = it.ord; });
    const orig = q.map((it, k) => [it, k]).sort((a, b) => a[0].ord - b[0].ord || a[1] - b[1]).map(([it]) => it);
    orig.forEach((it, k) => { it.ord = k; });
    return orig;
  };
  let browserQueueMark = 0;
  const markBrowserQueue = () => { browserQueueMark++; nameBrowserQueue(); };
  // A service's songs queued here without a name (from a page that didn't know it, or kept from
  // before): named by the node and kept so in the queue. A queue changed while the answer was on its way
  // is looked at once more; what gets no name is asked again at the next change of the queue.
  const nameless = (it) => it.track_id == null && /^(tidal|qobuz|deezer):track:/.test(it.uri || '') && (!it.title || (/^(Open Qobuz|Qobuz Player Widget)$/.test(it.title) && /^qobuz:/.test(it.uri)));
  let namingQueue = false;
  const nameBrowserQueue = async () => {
    if (namingQueue) return;
    namingQueue = true;
    const asked = new Set();
    try { for (let mark = -1; mark !== browserQueueMark;) {
      mark = browserQueueMark;
      const uris = [...new Set(state.browserQueue.filter(nameless).map((it) => it.uri))].filter((u) => !asked.has(u)).slice(0, 50);
      if (!uris.length) return;
      uris.forEach((u) => asked.add(u));
      const got = await describe(uris.map((u) => uriOf('song', npPageId(u))));
      const names = new Map(uris.map((u, k) => [u, got[k]]).filter(([, g]) => g && g.title));
      const named = state.browserQueue.filter((it) => nameless(it) && names.has(it.uri));
      if (!named.length) continue;
      for (const it of named) { const g = names.get(it.uri); Object.assign(it, { title: g.title, artist: it.artist || g.artist, album: it.album || g.album, album_id: it.album_id || g.album_id, image: it.image || g.image }); }
      saveBrowserQueue();
      if (isBrowser()) { renderBar(); queueShown(); if (!overlay.hidden) npStale(); }
    } } finally { namingQueue = false; }
  };
  const browserAppend = (items) => { const top = state.browserQueue.reduce((m, it) => (typeof it.ord === 'number' ? Math.max(m, it.ord) : m), -1); items.forEach((it, k) => { it.ord = top + 1 + k; }); state.browserQueue.push(...items); markBrowserQueue(); if (state.browserIndex === state.browserQueue.length - items.length - 1) clearPreload(); };
  // A new queue here: in its order, shuffled after the first song when shuffle is on (`shuffle`, from a
  // page's Play or Shuffle, sets the mode first; Shuffle starts on a random song)
  const browserLoad = (items, shuffle, startAt) => {
    clearPreload();
    const prevCur = state.browserQueue[state.browserIndex];
    if (prevCur && prevCur.ep_id && podReady()) {
      reportPodcastProgress(prevCur, browserTime() * 1000, true, false);
    }
    state.browserIndex = -1;
    podSeekPending = null;
    if (shuffle !== undefined) setBrowserShuffle(shuffle);
    items.forEach((it, k) => { it.ord = k; });
    if (browserShuffle()) shuffleFrom(items, shuffle ? 0 : 1);
    state.browserQueue = items;
    markBrowserQueue();
    const s0 = startAt !== undefined ? startAt : (items[0] && items[0].resume_ms > 5000 ? items[0].resume_ms / 1000 : 0);
    browserPlay(0, s0, true); renderModes();
  };
  const snapshotBrowserQueue = () => {
    const q = state.browserQueue;
    let idx = state.browserIndex;
    let pos = idx >= 0 && q[idx] ? Math.max(0, browserTime() || 0) : 0;
    if (idx < 0) {
      const saved = savedBrowserAt();
      if (saved) { idx = saved.index; pos = saved.pos; }
    }
    return {
      queue: q.map((it) => ({ ...it })),
      index: idx,
      pos,
      shuffle: browserShuffle(),
      repeat: browserRepeat(),
      count: q.length,
      mark: browserQueueMark,
    };
  };
  const clearBrowserQueue = () => {
    invalidateBrowserPlay();
    const snap = snapshotBrowserQueue();
    const cur = snap.index >= 0 ? state.browserQueue[snap.index] : null;
    if (cur && cur.ep_id && podReady()) reportPodcastProgress(cur, browserTime() * 1000, true, false);
    podSeekPending = null;
    if (state.starting && state.starting.zone === BROWSER) startDone();
    state.startError = null;
    browserPause();
    state.midRetry = null;
    state.restoredAt = null;
    if (state.ytOn) { yt.stop(); state.ytOn = false; ytPanel(null); }
    useNative(false);
    if (audioEl.getAttribute('src')) { audioEl.removeAttribute('src'); audioEl.load(); }
    releaseActiveBlob();
    state.browserQueue = [];
    state.browserIndex = -1;
    markBrowserQueue();
    snap.mark = browserQueueMark;
    try { localStorage.removeItem('pm.browserAt'); } catch { /* storage unavailable */ }
    saveBrowserQueue();
    return snap;
  };
  const restoreBrowserQueueSnapshot = (snap) => {
    if (!snap) return { ok: false, reason: 'gone' };
    if (state.browserQueue.length > 0 || browserQueueMark !== snap.mark) return { ok: false, reason: 'changed' };
    invalidateBrowserPlay();
    clearPreload();
    setBrowserShuffle(!!snap.shuffle);
    try { localStorage.setItem('pm.repeat', snap.repeat || 'off'); } catch { /* no storage */ }
    state.browserQueue = snap.queue.map((it) => ({ ...it }));
    const idx = snap.index >= 0 && snap.index < state.browserQueue.length ? snap.index : -1;
    if (idx >= 0) {
      const it = state.browserQueue[idx];
      state.browserIndex = idx;
      if (isBrowser()) {
        holdPlace(it, snap.pos);
        if (!(!ytStreamHere() && ytOf(it.uri)) && !(ytStreamHere() && ytOf(it.uri) && !ytEnabledHere())) {
          audio.preload = 'metadata';
          browserSrc(it);
        }
        mediaSessionUpdate(it);
      } else {
        // Switched to a node zone before Undo: hold position for return without touching active audio/MediaSession.
        state.restoredAt = { it, pos: snap.pos };
      }
    } else {
      state.browserIndex = -1;
    }
    if (state.starting && state.starting.zone === BROWSER) startDone();
    state.startError = null;
    markBrowserQueue();
    saveBrowserQueue();
    renderModes();
    return { ok: true, count: snap.count };
  };
  // (`ifChanged`: asked by the bar's draw, several times a second: nothing to do while both modes are
  // as they were; whoever draws mode buttons anew (Now playing, the Queue page) asks without it)
  let modesShown = '';
  const renderModes = (ifChanged) => {
    const r = !isBrowser() && repeatPending.has(state.zone) ? repeatPending.get(state.zone).value : zoneRepeat();
    const sh = !isBrowser() && shufflePending.has(state.zone) ? shufflePending.get(state.zone).value : zoneShuffle();
    { const now = `${r} ${sh}`; if (ifChanged && now === modesShown) return; modesShown = now; }
    const rWords = { off: 'Repeat: off', all: 'Repeat: the whole queue', one: 'Repeat: this song' }[r]; const sWords = `Shuffle: ${sh ? 'on' : 'off'}`;
    // (on: the accent and a dot under the icon, not colour alone; the state is in the label too)
    const mark = (b, on, words, ic) => { if (ic && b.dataset.ic !== ic) { b.innerHTML = icon(ic); b.dataset.ic = ic; } b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); b.setAttribute('aria-label', words); b.title = words; };
    $$('#repeatbtn, [data-npt="repeat"]').forEach((b) => mark(b, r !== 'off', rWords, r === 'one' ? 'repeat-one' : 'repeat'));
    $$('#shufflebtn, [data-npt="shuffle"]').forEach((b) => mark(b, sh, sWords));
    const qs = $('#qshuffle'); if (qs && qs.dataset.on !== String(sh)) { qs.dataset.on = String(sh); qs.classList.toggle('primary', sh); qs.setAttribute('aria-pressed', String(sh)); qs.innerHTML = `${icon('shuffle')} Shuffle ${sh ? 'on' : 'off'}`; qs.title = sh ? 'Shuffle is on: press to play the queue in its order again' : 'Play what comes next in a random order; the playing song stays'; }
  };
  const cycleRepeat = async () => {
    if (isBrowser()) { const next = REPEATS[(REPEATS.indexOf(zoneRepeat()) + 1) % REPEATS.length]; try { localStorage.setItem('pm.repeat', next); } catch { /* no storage */ } clearPreload(); maybePreloadNext(); renderModes(); return; }
    // (in the zone's turn, like a load, which carries the repeat as it is when it goes)
    const zid = state.zone; if (!needZone(zid)) return;
    const cur = repeatPending.has(zid) ? repeatPending.get(zid).value : zoneRepeat();
    const next = REPEATS[(REPEATS.indexOf(cur) + 1) % REPEATS.length];
    const mine = askMode(repeatPending, zid, next);
    // (a 204 says the node took it, not that nothing changed since: another app may have set repeat
    // after it, its event already here. The zone is read again in the same turn, so a load after it
    // carries the node's repeat; the read is kept only if no event came while it was on its way)
    try {
      await zoneOp(zid, async (t) => {
        const ev0 = evOf(zid); const st = await api('PUT', `/zones/${encodeURIComponent(zid)}/repeat`, { repeat: next }, { signal: t.signal });
        if (st && st.id) { applyAnswer(st, ev0); return; }
        // (a read that fails leaves the change made: it is taken here unless an event came since the PUT)
        const ev1 = evOf(zid); const zs = await api('GET', `/zones/${encodeURIComponent(zid)}`, undefined, { signal: t.signal }).catch(() => null);
        if (zs && zs.id) applyAnswer(zs, ev1); else if (state.zones[zid] && evOf(zid) === ev0) state.zones[zid].repeat = next;
      });
    } catch (e) { toast(e.message, 'error'); } finally { doneMode(repeatPending, zid, mine); }
  };
  // The node's mode, set (a node from before modes answers 404/405: it says to update)
  const setZoneShuffle = async (on, zid = state.zone, signal) => {
    const ev0 = evOf(zid);
    let st; try { st = await api('PUT', `/zones/${encodeURIComponent(zid)}/shuffle`, { shuffle: on }, { signal }); } catch (e) { throw noRoute(e); }
    if (st && st.id) applyAnswer(st, ev0); else if (state.zones[zid] && evOf(zid) === ev0) state.zones[zid].shuffle = on;
  };
  // (two presses before the node answers, on two copies: the second turns the first's choice back)
  // (the mode buttons carry data-repeat: a press while the last one is still on its way turns the
  // choice back, so every press runs; the busy guard would drop it)
  const toggleShuffle = async () => {
    if (isBrowser()) {
      const on = !browserShuffle();
      const q = state.browserQueue; const cur = q[state.browserIndex];
      if (on) { q.forEach((it, k) => { it.ord = k; }); shuffleFrom(q, state.browserIndex + 1); } else { state.browserQueue = browserOrder(); if (cur) state.browserIndex = state.browserQueue.indexOf(cur); }
      if (q.length) markBrowserQueue();
      // (Up next in Now playing and the Queue page show the new order: their rows play by position)
      setBrowserShuffle(on); clearPreload(); maybePreloadNext(); renderModes(); if (state.view === 'queue') render(); if (!$('#nowplaying').hidden) renderNowPlaying(); return;
    }
    // (one write at a time per zone, in the order pressed: the last press is the node's last word)
    const zid = state.zone; if (!needZone(zid)) return;
    const on = !(shufflePending.has(zid) ? shufflePending.get(zid).value : zoneShuffle());
    const mine = askMode(shufflePending, zid, on); // (the press shows at once)
    try { await zoneOp(zid, (t) => setZoneShuffle(on, zid, t.signal)); refreshQueue(); } catch (e) { toast(e.message, 'error'); } finally { doneMode(shufflePending, zid, mine); }
  };
  $('#repeatbtn').onclick = cycleRepeat;
  $('#shufflebtn').onclick = toggleShuffle;
  $('#toggle').onclick = () => transport({ action: 'toggle', shown: $('#toggle').getAttribute('aria-label') });
  // Next and Previous pressed twice skip twice: they don't wait for the last press (data-repeat)
  $('#next').dataset.repeat = ''; $('#prev').dataset.repeat = '';
  $('#next').onclick = () => transport({ action: 'next' });
  $('#prev').onclick = () => transport({ action: 'previous' });
  const seek = $('#seek');
  // (read out as the time it is moved to; renderBar writes the playing time again once it is let go)
  seek.addEventListener('input', () => { seek.dataset.dragging = '1'; setFill(seek); const z = currentZone(); const d = z && z.now_playing ? z.now_playing.duration_ms : 0; if (d) { seek._barWords = `${fmt((seek.value / 1000) * d)} of ${fmt(d)}`; seek.setAttribute('aria-valuetext', seek._barWords); } });
  // (a drag let go on its start value sends no change: the bar's seek let go too)
  for (const ev of ['pointerup', 'pointercancel', 'touchend', 'touchcancel']) seek.addEventListener(ev, () => { setTimeout(() => { delete seek.dataset.dragging; }, 0); }, { passive: true });
  seek.addEventListener('change', () => {
    delete seek.dataset.dragging;
    if (!state.zonesSeen && !isBrowser()) return;
    const z = currentZone(); const d = z && z.now_playing ? z.now_playing.duration_ms : 0;
    if (!d) return;
    transport({ action: 'seek', position_ms: Math.round((seek.value / 1000) * d) });
  });
