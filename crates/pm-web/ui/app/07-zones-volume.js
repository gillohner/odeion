  // The YouTube panel: YouTube's terms want its player visible, so it shows while a YouTube item plays
  const ytPanel = (it) => { const p = $('#ytpanel'); if (!p) return; if (it) { $('#yttitle').textContent = it.title || 'YouTube'; p.hidden = false; fitEmbed(); } else p.hidden = true; };
  $('#ytmin').onclick = () => { const p = $('#ytpanel'); const small = !p.classList.contains('small'); p.classList.toggle('small', small); $('#ytmin').setAttribute('aria-expanded', String(!small)); $('#ytmin').title = small ? 'Show the video' : 'Make the video smaller'; fitEmbed(); };
  // A YouTube item that can't be embedded (the uploader turned it off, removed, private): say so and go on
  yt.addEventListener('yterror', (e) => {
    const it = state.browserQueue[state.browserIndex];
    const why = { 2: 'the link is not a valid video', 5: `${hereName().toLowerCase()} cannot play it`, 100: 'the video is gone or private', 101: 'YouTube only plays it on youtube.com (its owner turned that off, or YouTube wants you signed in first: see the player)', 150: 'YouTube only plays it on youtube.com (its owner turned that off, or YouTube wants you signed in first: see the player)' }[e.detail] || `YouTube error ${e.detail}`;
    toast(`\u201c${(it && it.title) || 'This video'}\u201d can't play here: ${why}.`, 'error');
    if (state.browserIndex + 1 < state.browserQueue.length) browserPlay(state.browserIndex + 1);
  });
  const isBrowser = () => state.zone === BROWSER;
  // What the app's own player says of what plays: the path, as a zone reports it
  const nativePath = () => { const n = state.natOn && !state.ytOn ? nat.status() : null; const np = n && n.now_playing; return np ? { signal_path: np.signal_path, source_format: np.source_format, output_format: np.output_format, format: np.format || null } : {}; };
  // Where the bar's song is, in seconds: a song held at its place whose file hasn't opened is
  // there, not at 0:00 (holdPlace)
  const browserTime = () => { const r = state.restoredAt; return r && r.it === state.browserQueue[state.browserIndex] && audio.readyState < 1 ? r.pos : audio.currentTime; };
  const browserTransport = () => (audio.paused ? (browserTime() > 0 && !audio.ended || (state.natOn && nat.status() && nat.status().transport === 'paused') ? 'paused' : 'stopped') : 'playing');
  const browserState = () => {
    const it = state.browserQueue[state.browserIndex];
    return {
      id: BROWSER, name: hereName(), output: 'browser',
      transport: browserTransport(),
      queue_index: state.browserIndex,
      // Why the app's player paused (the node took this phone's output, the DAC went, the stream
      // broke): said in the bar
      error: (() => { const n = state.natOn ? nat.status() : null; return n && n.transport === 'paused' ? n.error : null; })(),
      now_playing: it ? { item: it, position_ms: browserTime() * 1000, duration_ms: (it.duration_ms && (!Number.isFinite(audio.duration) || it.stream)) ? it.duration_ms : (audio.duration || 0) * 1000, signal_path: null, ...nativePath() } : null,
    };
  };
  const currentZone = () => (isBrowser() ? browserState() : state.zones[state.zone]);
  // The Null output is for developers: hidden unless switched on in About this node (it stays
  // listed while it is the zone in use)
  const devOutput = (id) => /^null/.test(String(id || ''));
  const TOKEN_GUIDE = 'https://github.com/gillohner/pubky-music-node/blob/main/docs/guides/troubleshooting.md#it-asks-for-a-token-or-the-token-is-refused';
  // Group outputs (POST /zones): speakers of one kind, kept in sync. Sonos, HEOS and BluOS speakers
  // become that system's own group; outputs the node keeps in time itself (caps.groupable:
  // squeezelite, the app's players on hw: DACs) a node group, of outputs that share a sample
  // rate. Kinds don't mix, and other outputs (which the API would only group loosely) aren't offered.
  const GROUP_KINDS = [['sonos', 'Sonos'], ['heos', 'HEOS (Denon, Marantz)'], ['bluos', 'BluOS (Bluesound, NAD)'], ['node', 'Squeezelite players'], ['net', 'The app\u2019s players on a DAC']];
  const groupKind = (o) => o.group_by || (o.caps && o.caps.groupable ? (/^net:/.test(o.id) ? 'net' : 'node') : null);
  const groupSync = (picked) => {
    if (picked.length < 2) return '';
    const k = groupKind(picked[0]);
    if (k === 'heos') return 'HEOS groups them itself, in sync (if HEOS doesn’t know one of them, they play loosely synced).';
    return k === 'node' || k === 'net' ? 'In sync: the node keeps them in time sample by sample.' : `${k === 'sonos' ? 'Sonos' : 'BluOS'} groups them itself, in sync.`;
  };
  // Who is using the page (#46): the owner, or a listener with their own Ring sign-in, who plays
  // the shared library on the zones the owner opened and has nothing of the owner's
  const isListener = () => !!(state.me && state.me.role === 'listener');
  const isOwner = () => !isListener();
  // What the page shows and hides goes by what the node says this caller can do (GET /v1/me's
  // `can`: the capability names of crates/pm-api/src/access.rs, in snake case). Without the list
  // (the offline app, a backend that has no roles) it is the role as before: the owner everything,
  // someone with music access what the node gives them.
  const LISTENER_CAN = new Set(['artwork', 'session', 'library', 'zone_list', 'zone_use', 'collections', 'own', 'own_play', 'own_sign_in_state', 'own_sign_in']);
  const can = (cap) => { const me = state.me; return me && Array.isArray(me.can) ? me.can.includes(cap) : !isListener() || LISTENER_CAN.has(cap); };
  // ---- people & access: the words the owner's screen and a person's own Settings share ----
  // "Kitchen", "Kitchen and Den", "Kitchen, Den and Hall", "Kitchen, Den, Hall and 2 more"
  const listWords = (names) => { const n = names.length > 4 ? [...names.slice(0, 3), `${names.length - 3} more`] : names; return n.length < 2 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`; };
  // What someone the owner added can and can't do, in plain words: [capability, words]. `o.has(cap)`
  // says whether they can; `o.their`, `o.owners` and `o.zones` fit the words to who reads them.
  // `o.noZone`: what "can't" says when no zone is open to them (then `o.has('zone_use')` is false).
  const CAN_WORDS = [
    ['library', () => 'Play and search this node’s library'],
    ['zone_use', (o) => o.zones],
    ['collections', (o) => `Keep ${o.their} own bookmarks and collections, on ${o.their} own Pubky account`],
    ['own_sign_in', (o) => `Sign in to ${o.their} own TIDAL, Qobuz or Spotify`],
    ['own', () => 'Report a problem'],
  ];
  const CANT_WORDS = [
    ['zone_use', (o) => o.noZone || ''],
    ['settings', () => 'Change settings'],
    ['library_manage', () => 'Add, change or remove music'],
    ['owner_music', (o) => `See ${o.owners} bookmarks, collections, tags or history`],
    ['people', () => 'Add or remove people'],
    ['backup', () => 'Back up or restore'],
    ['zone_manage', () => 'Change zones and speakers'],
  ];
  const canLists = (o) => {
    const col = (title, mark, rows) => (rows.length ? `<div class="pa-col"><h4 class="pa-col-h">${esc(title)}</h4><ul class="pa-points ${mark}">${rows.map(([, words]) => `<li>${icon(mark === 'pa-yes' ? 'check' : 'close')}<span>${esc(words(o))}</span></li>`).join('')}</ul></div>` : '');
    return `<div class="pa-cando">${col(o.canTitle, 'pa-yes', CAN_WORDS.filter(([cap, words]) => o.has(cap) && words(o)))}${col(o.cantTitle, 'pa-no', CANT_WORDS.filter(([cap, words]) => !o.has(cap) && words(o)))}</div>`;
  };
  // A sign-in on this node as its list shows it (GET /v1/me/sign-ins, `sign_ins` in GET /v1/people):
  // what it said it is, since when, the day it was last used, and whether it signed in from
  // somewhere other than the node's own network (remote access, a tunnel, a public address)
  const signInName = (s) => s.label || { browser: 'A browser', app: 'An app' }[s.kind] || 'A browser or app';
  // (`last_used` is the start of a UTC day: read as that day, wherever the reader is)
  const signInNote = (s) => [
    s.created_at ? `since ${new Date(s.created_at * 1000).toLocaleDateString()}` : '',
    s.last_used == null ? '' : s.last_used >= Math.floor(Date.now() / 86400000) * 86400 ? 'last used today' : `last used ${new Date(s.last_used * 1000).toLocaleDateString(undefined, { timeZone: 'UTC' })}`,
    s.remote ? 'signed in away from home' : '',
  ].filter(Boolean).join(' · ');
  // The caller's own sign-ins, drawn into `host` as settings rows: this one first (hereName: "This
  // browser", "This computer", "This phone"), with `control` (the owner's Log out), then every other
  // one with Sign out, and "Sign out all others".
  // Loading, "Only this one", and an error with Try again. `kept`: the caller's `{ list }`, so a page
  // drawn again shows the last answer at once while it asks again. `wire(host)` runs after every draw.
  const mountSignIns = (host, { control = '', kept = {}, wire = null } = {}) => {
    if (!host) return;
    const row = (name, note, ctl, attr = '') => `<div class="set-row" ${attr}><div class="set-label"><div class="set-name">${name}</div>${note ? `<p class="set-help">${note}</p>` : ''}</div>${ctl ? `<div class="set-ctl">${ctl}</div>` : ''}</div>`;
    const here = (list) => {
      const cur = (list || []).find((s) => s.current);
      const note = cur ? esc([cur.label, signInNote(cur)].filter(Boolean).join(' · ')) : !list ? '' : state.token ? 'Logged in with the password for apps.' : 'No log in is needed here: this node has no password for apps.';
      return row(esc(hereName()), note, control, 'data-si-here');
    };
    const draw = (list, error) => {
      const others = (list || []).filter((s) => !s.current);
      host.innerHTML = here(list) + (error
        ? `<div class="set-row" data-si-error><div class="set-label"><p class="set-help pa-err" role="alert">Couldn’t read the other sign-ins: ${esc(error)}</p></div><div class="set-ctl"><button class="btn sm again" data-si-retry>Try again</button></div></div>`
        : !list ? '<div class="set-row" data-si-loading aria-busy="true"><div class="skeleton pa-skel"></div></div>'
          : !others.length ? '<div class="set-row" data-si-none><div class="set-label"><p class="set-help">Only this one.</p></div></div>'
            : others.map((s) => row(esc(signInName(s)), esc(signInNote(s)), `<button class="btn sm" data-si-end="${esc(s.id)}" aria-label="Sign out ${esc(signInName(s))}, ${esc(signInNote(s))}">Sign out</button>`, `data-si="${esc(s.id)}"`)).join('')
              + `<div class="set-row" data-si-rest><div class="set-label"><p class="set-help">${others.length === 1 ? 'One other is signed in.' : `${others.length} others are signed in.`}</p></div><div class="set-ctl"><button class="btn sm" data-si-all>Sign out all others</button></div></div>`);
      $$('[data-si-end]', host).forEach((b) => b.onclick = async () => {
        const s = others.find((x) => x.id === b.dataset.siEnd); const ids = others.map((x) => x.id); const at = ids.indexOf(b.dataset.siEnd);
        try { await api('DELETE', `/me/sign-ins/${encodeURIComponent(b.dataset.siEnd)}`); toast(`Signed out: ${s ? signInName(s) : 'that sign-in'}`); } catch (e) { toast(e.message, 'error'); }
        // (found by its value: an id from the node is never made into a selector)
        await load([ids[at + 1], ids[at - 1]].filter(Boolean).map((id) => () => $$('[data-si-end]', host).find((x) => x.dataset.siEnd === id)));
      });
      const all = $('[data-si-all]', host); if (all) all.onclick = async () => {
        const go = await choiceDialog({ title: 'Sign out all other browsers and apps?', text: `Each of them has to log in again with Pubky Ring. ${hereName()} stays logged in.`, choices: [{ label: 'Sign out all others', value: true, primary: true, danger: true }] });
        if (!go) { all.focus(); return; }
        try { const r = await api('DELETE', '/me/sign-ins'); toast(r && r.ended === 1 ? 'Signed out one other browser or app' : `Signed out ${r && r.ended != null ? r.ended : 'the'} other browsers and apps`); } catch (e) { toast(e.message, 'error'); }
        await load([]);
      };
      const again = $('[data-si-retry]', host); if (again) again.onclick = () => load([() => $('[data-si-end]', host), () => $('[data-si-all]', host)]);
      if (wire) wire(host);
    };
    // `focus`: where the focus goes when the control that had it is gone after the draw: functions
    // that find it (the next row's Sign out), else this browser's own control, else the list itself
    const load = async (focus = null) => {
      const had = !!focus && host.contains(document.activeElement);
      let list = null; let error = null;
      try { list = await api('GET', '/me/sign-ins'); if (!Array.isArray(list)) throw new Error('The node’s answer was not a list.'); } catch (e) { list = null; error = e.message; }
      if (!host.isConnected) return;
      const same = !error && kept.list && JSON.stringify(kept.list) === JSON.stringify(list) && !$('[data-si-loading], [data-si-error]', host);
      if (!error) kept.list = list;
      if (!same) draw(error ? null : list, error);
      if (had && !host.contains(document.activeElement)) { const to = [...focus, () => $('[data-si-here] .btn', host)].map((find) => find()).find(Boolean) || host; to.focus({ preventScroll: to === host }); }
    };
    host.tabIndex = -1;
    draw(kept.list || null, null);
    return load();
  };
  // The last list this log in was shown (another log in in the same tab starts without one)
  const keptSignIns = () => { if (!state.mySignIns || state.mySignIns.by !== state.token) state.mySignIns = { by: state.token, list: null }; return state.mySignIns; };
  // The apps the owner gave a password of their own (GET /v1/node/app-passwords), drawn into `host`:
  // each with when it was made and last used, and Remove (asked first); then a name field and
  // "Make a password", whose password shows once, with Copy, until the page is drawn again.
  // Loading, none yet, and an error with Try again.
  const mountAppPasswords = (host) => {
    if (!host) return;
    const row = (name, note, ctl, attr = '') => `<div class="set-row" ${attr}><div class="set-label"><div class="set-name">${name}</div>${note ? `<p class="set-help">${note}</p>` : ''}</div>${ctl ? `<div class="set-ctl">${ctl}</div>` : ''}</div>`;
    const note = (a) => [
      a.created_at ? `made ${new Date(a.created_at * 1000).toLocaleDateString()}` : '',
      a.last_used == null ? 'not used yet' : a.last_used >= Math.floor(Date.now() / 86400000) * 86400 ? 'last used today' : `last used ${new Date(a.last_used * 1000).toLocaleDateString(undefined, { timeZone: 'UTC' })}`,
    ].filter(Boolean).join(' · ');
    const form = '<div class="set-row set-block" data-ap-new><div class="set-label"><label class="set-name" for="apname">Give an app its own password</label><p class="set-help">Name the app, then copy its password into it.</p><div class="toolbar"><input class="input" id="apname" maxlength="60" placeholder="The app’s name, e.g. Home Assistant" autocomplete="off"><button class="btn" id="apgo">Make a password</button></div><p class="field-err small" id="apnameerr" role="alert" hidden></p><div id="apout" aria-live="polite"></div></div></div>';
    let shown = '';
    const draw = (list, error) => {
      const typed = $('#apname', host) ? $('#apname', host).value : '';
      host.innerHTML = (error
        ? `<div class="set-row" data-ap-error><div class="set-label"><p class="set-help pa-err" role="alert">Couldn’t read the apps: ${esc(error)}</p></div><div class="set-ctl"><button class="btn sm again" data-ap-retry>Try again</button></div></div>`
        : !list ? '<div class="set-row" data-ap-loading aria-busy="true"><div class="skeleton pa-skel"></div></div>'
          : !list.length ? '<div class="set-row" data-ap-none><div class="set-label"><p class="set-help">No app has a password of its own yet.</p></div></div>'
            : list.map((a) => row(esc(a.name), esc(note(a)), `<button class="btn sm danger" data-ap-del="${esc(a.id)}" aria-label="Remove the password of ${esc(a.name)}">Remove…</button>`, `data-ap="${esc(a.id)}"`)).join(''))
        + form;
      $('#apname', host).value = typed;
      $('#apout', host).innerHTML = shown;
      $$('[data-ap-del]', host).forEach((b) => b.onclick = async () => {
        const a = (list || []).find((x) => x.id === b.dataset.apDel); const name = a ? a.name : 'this app';
        const go = await choiceDialog({ title: `Remove the password of ${name}?`, text: `${name} stops working with this node at once. Your other apps go on.`, choices: [{ label: 'Remove', value: true, primary: true, danger: true }] });
        if (!go) { b.focus(); return; }
        try { await api('DELETE', `/node/app-passwords/${encodeURIComponent(b.dataset.apDel)}`); toast(`Removed the password of ${name}`); } catch (e) { toast(e.message, 'error'); }
        await load();
        const next = $('[data-ap-del]', host) || $('#apname', host); if (next) next.focus();
      });
      const err = $('#apnameerr', host);
      $('#apname', host).oninput = () => { err.hidden = true; };
      $('#apgo', host).onclick = async () => {
        const name = $('#apname', host).value.trim();
        if (!name) { err.textContent = 'Name the app first.'; err.hidden = false; $('#apname', host).focus(); return; }
        let made;
        try { made = await api('POST', '/node/app-passwords', { name }); } catch (e) { toast(e.message, 'error'); return; }
        shown = `<p class="small pa-newpass">The password of ${esc(made.name)}, shown only now. Copy it into the app (a Subsonic app takes it as its password).</p><div class="toolbar"><code class="pa-code" data-ap-made>${esc(made.password)}</code><button class="btn sm primary" data-copylink="${esc(made.password)}">Copy</button></div>`;
        $('#apname', host).value = '';
        await load();
        const copy = $('#apout [data-copylink]', host); if (copy) copy.focus();
      };
      const again = $('[data-ap-retry]', host); if (again) again.onclick = () => load();
    };
    const load = async () => {
      let list = null; let error = null;
      try { list = await api('GET', '/node/app-passwords'); if (!Array.isArray(list)) throw new Error('The node’s answer was not a list.'); } catch (e) { list = null; error = e.message; }
      if (!host.isConnected) return;
      draw(list, error);
    };
    host.tabIndex = -1;
    draw(null, null);
    return load();
  };
  // Offline (the app's local server, pm-offline): only what this device keeps, played here
  const isOffline = () => !!(state.info && state.info.offline);
  const OFFLINE_VIEWS = new Set(['downloads', 'queue', 'settings']);
  // Phone mode (the app's own backend, no node): /v1/info lists what it can do. A node lists no
  // capabilities and can do everything; a name the phone doesn't list (zones, home, pubky…) is off
  const phoneMode = () => !!(state.info && state.info.mode === 'phone');
  // What this backend offers (/v1/info capabilities: a node has none listed and offers all; the
  // phone's own backend lists what it does). Not `can`, which is what this person may do (state.me)
  const offers = (cap) => !state.info || !Array.isArray(state.info.capabilities) || state.info.capabilities.includes(cap);
  // Phone-only local YouTube audio proxy: nodes list no capabilities (offers(x) is true on a node)
  // and play YouTube in This browser via YouTube's own player, so require an explicit phone capability.
  const ytStreamHere = () => phoneMode() && Array.isArray(state.info?.capabilities) && state.info.capabilities.includes('youtube-stream');
  // Before /v1/sources loads, state.sources is null; fail closed in APK so restored off-state queues never probe YouTube.
  const ytEnabledHere = () => Array.isArray(state.sources) && state.sources.some((x) => x.id === 'youtube' && x.enabled !== false);
  const PHONE_CAPS = ['search', 'items', 'sources', 'library', 'songs', 'bookmarks', 'collections', 'listens', 'reviews', 'tags', 'add-songs', 'homeserver-files', 'service-library', 'service-downloads', 'home', 'lyrics', 'ai', 'podcasts', 'radio'];
  const PHONE_VIEWS = { search: ['search', 'person'], items: ['item', 'releases', 'source-item', 'source-artist'], sources: ['sources'], podcasts: ['podcasts', 'podcast'], radio: ['radio'], library: ['albums', 'artists', 'tracks', 'genres', 'genre'], songs: ['downloads'], home: ['home', 'home-section', 'person'], bookmarks: ['favourites'], tags: ['tags', 'tag'], collections: ['playlists', 'playlist', 'smart', 'smart-edit', 'shared'] };
  const phoneView = (v) => v === 'queue' || v === 'settings' || Object.entries(PHONE_VIEWS).some(([c, vs]) => offers(c) && vs.includes(v));
  const canOpenShared = () => (phoneMode() ? phoneView('shared') : offers('pubky'));
  const phoneHome = () => (offers('home') ? 'home' : offers('search') ? 'search' : offers('library') ? 'tracks' : 'settings');
  const LISTENER_VIEWS_OFF = new Set(['radio', 'identify', 'dashboard', 'add-music']);
  // "No zone" as a node before that choice keeps it: a list of one zone without a name
  const noZoneList = (l) => Array.isArray(l) && l.length > 0 && l.every((id) => id === '');
  const zoneOpen = (z) => !isListener() || !state.me.zones || z.id === BROWSER || state.me.zones.includes(z.id);
  // The phone's own zone (the node's, on this app's output) while the app plays its music itself:
  // one "This phone" in the phone's picker; listed again while it is the zone in use or plays
  const ownZoneHidden = (z) => nativeOk() && z.id !== state.zone && z.transport !== 'playing' && ((window.pmDesktop && window.pmDesktop.outputs) || []).includes(z.output);
  // A zone's state in one word, the same in every zone list (the Zones page, Settings, Play to,
  // Playing on): playing or paused, "error" for one stopped by an error, and none for a quiet
  // stopped zone (its "Nothing playing" says so)
  const zoneStateWord = (z) => (z.transport === 'stopped' ? (z.error ? 'error' : '') : z.transport || '');
  const zoneStatePill = (z) => { const w = zoneStateWord(z); return w ? `<span class="pill ${w === 'playing' ? 'ok' : w === 'error' ? 'bad' : ''}">${esc(w)}</span>` : ''; };
  // The same word in a list row's small state slot (Play to, Playing on); an error is in the warning
  // colour, its reason in the tooltip and for a screen reader (the Zones card shows it)
  const zoneStateText = (z) => { const w = zoneStateWord(z); return w === 'playing' ? `${icon('play')} playing` : w === 'error' ? `<span class="warn-text" title="${esc(z.error)}">error<span class="sr-only">: ${esc(z.error)}</span></span>` : esc(w); };
  const zoneList = () => { const zs = Object.values(state.zones).filter((z) => (state.devOutputs || !devOutput(z.output) || z.id === state.zone) && zoneOpen(z) && !ownZoneHidden(z)); return appPlatform() && zs.length ? [...zs, browserState()] : [browserState(), ...zs]; };
  // The browser's queue survives a reload, every song with where it was (UX review #6): stream
  // links are rebuilt on load (they carry the token), live radio is not kept.
  let lastSavedQueue = '';
  const isLiveRadio = (it) => (it.album === 'Internet radio' && /^https?:/.test(it.uri || '')) || /^radio:track:/.test(it.uri || '');
  // Every 2 s, and at once when the page is hidden or closed (a phone's app is usually ended in
  // the background, so a song queued just before would otherwise be gone after a reload)
  const saveBrowserQueue = () => {
    if (accountForgotten || window.__pmAppWiped) return;
    try {
      const keep = state.browserQueue.filter((it) => !isLiveRadio(it)).map((it) => { const { stream, nativeNo, ...rest } = it; return rest; });
      const j = JSON.stringify(keep);
      if (j !== lastSavedQueue) { lastSavedQueue = j; localStorage.setItem('pm.browserQueue', j); }
      const cur = state.browserQueue[state.browserIndex];
      // (the song itself with its place: the queue can change before the place comes back)
      // (a song brought back that hasn't opened, its file not answering: still where it was left)
      const pos = browserTime();
      if (cur && !isLiveRadio(cur)) localStorage.setItem('pm.browserAt', JSON.stringify({ index: state.browserQueue.slice(0, state.browserIndex).filter((it) => !isLiveRadio(it)).length, id: cur.id, pos: Math.floor(pos || 0) }));
    } catch { /* storage unavailable */ }
  };
  setInterval(saveBrowserQueue, 2000);
  window.addEventListener('pm:appwipe', () => { accountForgotten = true; state.browserQueue = []; state.browserIndex = -1; });
  window.addEventListener('pagehide', saveBrowserQueue);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveBrowserQueue(); });
  // The saved song and its position, if it is still in the queue (whose stream links are rebuilt:
  // they carry the token). The song is found by its id, the saved index only a hint: Shuffle, Play
  // next or a Queue page edit before the place comes back (right after a reload) moves it, and the
  // song at the old index is another one. (A place saved before the id was kept: by its index.)
  const savedBrowserAt = () => {
    for (const it of state.browserQueue) if (!it.stream && it.track_id == null) { const u = streamUrlFor(it.uri); if (u) it.stream = u; }
    let at = null; try { at = JSON.parse(localStorage.getItem('pm.browserAt') || 'null'); } catch { /* none */ }
    if (!at || typeof at !== 'object') return null;
    const q = state.browserQueue; const hint = Number.isInteger(at.index) ? at.index : -1;
    const index = at.id == null ? hint : q[hint] && q[hint].id === at.id ? hint : q.findIndex((it) => it.id === at.id);
    return q[index] ? { index, pos: Number(at.pos) || 0 } : null;
  };
  // A song in the bar, paused at a place, whose file is opening (after a reload, or moved here
  // paused from a zone): the bar, the saver and a Move show that place until it opens, and Play on
  // a file that didn't open starts it there (browserResume)
  const holdPlace = (it, pos) => {
    state.restoredAt = { it, pos };
    // Once it opens, at its place (moved by a seek meanwhile), and from then on an ordinary song: a
    // later break picks up where it broke. A play that took over first (Play on a file that didn't
    // open, from its place or a seek's) is left where it is
    audio.addEventListener('loadedmetadata', () => {
      const r = state.restoredAt; if (!r || r.it !== it || state.browserQueue[state.browserIndex] !== it) return;
      state.restoredAt = null;
      if (typeof applyPodcastSpeed === 'function') applyPodcastSpeed(it);
      if (r.pos > 0) { try { audio.currentTime = r.pos; } catch { /* not seekable */ } }
      renderBar();
    }, { once: true });
  };
  // Back where it was, paused: the song in the bar and its position
  const restoreBrowserQueue = () => {
    if (typeof clearPreload === 'function') clearPreload();
    nameBrowserQueue();
    const at = savedBrowserAt();
    const it = at && state.browserQueue[at.index];
    if (!it) return;
    state.browserIndex = at.index;
    if (ytStreamHere() && ytOf(it.uri) && !ytEnabledHere()) {
      renderBar();
      if (isBrowser()) queueShown();
      return;
    }
    holdPlace(it, at.pos);
    audio.preload = 'metadata';
    browserSrc(it);
    renderBar();
    // (the Queue page opened by the reload was drawn before the place came back: its song is marked now)
    if (isBrowser()) queueShown();
  };
  // (a Queue page drawn for the zone gone is drawn again for this browser: its buttons were the gone zone's)
  const safeGetStorage = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const phoneRemoteMode = () => typeof shellMode === 'function' && shellMode() === 'phone' && !isOffline() && !phoneMode();
  const browserPlaying = () => isBrowser() && ((!audio.paused && !audio.ended) || !!state.natOn || !!state.ytOn || !!(state.starting && state.starting.zone === BROWSER));
  const isGroupZone = (zid, oldZ = null) => !!(
    ((oldZ || (state.zones && state.zones[zid])) && groupMemberIds(oldZ || state.zones[zid]).length)
    || isGroupId(zid)
    || (state.zoneChoice && state.zoneChoice.group && state.zoneChoice.zone === zid)
    || (state.removedGroups && state.removedGroups.has(zid))
  );
  // One pure zone-selection rule (no DOM, no storage, no writes). `ensureZone` only calls it and applies the answer.
  const resolveZone = ({
    phone = false,
    zones = {},
    storedZone = '',
    storedZoneName = '',
    storedIsGroup = false,
    storedGone = '',
    browserPicked = false,
    browserIsPlaying = false,
    alongGroup = '',
    ownZone = '',
    ownPlayer = false,
    devOutputs = false,
    usableZones = null,
    canPick = null,
  } = {}) => {
    const zMap = zones || {};
    const playable = canPick || ((z) => (devOutputs || !devOutput(z.output)));
    // 1. This browser was picked by the person, or is playing: This browser.
    if (browserIsPlaying || browserPicked) {
      return { zone: BROWSER, why: browserIsPlaying ? 'browser-playing' : 'browser-picked', save: false };
    }
    // 2. The stored zone is on the node: that zone, whatever its output is and whoever chose it.
    if (storedZone && storedZone !== BROWSER && zMap[storedZone]) {
      return { zone: storedZone, name: zMap[storedZone].name, why: 'stored', save: false };
    }
    // Desktop keeps main's behavior (This browser when missing or nothing stored) for display only: never writes storage.
    if (!phone) {
      return { zone: BROWSER, why: storedZone && storedZone !== BROWSER ? 'desktop-missing' : 'desktop-default', save: false };
    }
    // 3. Stored zone is missing and was a group: replacing group, else own zone, else none ("<name> ended").
    if (storedZone && storedZone !== BROWSER && storedIsGroup) {
      if (alongGroup && zMap[alongGroup]) {
        const rz = zMap[alongGroup];
        return { zone: alongGroup, name: rz.name, why: 'group-replaced', save: true, isGroup: !!(groupMemberIds(rz).length || isGroupId(alongGroup)) };
      }
      if (ownZone && zMap[ownZone]) {
        const oz = zMap[ownZone];
        return { zone: ownZone, name: oz.name, why: 'group-own-zone', save: true, isGroup: !!(groupMemberIds(oz).length || isGroupId(ownZone)) };
      }
      const goneName = storedZoneName || 'That group';
      return { zone: '', why: 'group-ended', goneName, storeGone: goneName, save: true };
    }
    // 4. Stored zone is missing and was no group: it stays, shown as unavailable.
    if (storedZone && storedZone !== BROWSER) {
      return { zone: storedZone, name: storedZoneName, why: 'stored-unavailable', save: false };
    }
    // 5. A group ended earlier (the stored mark): none, until a pick.
    if (storedGone) {
      return { zone: '', why: 'gone-mark', goneName: storedGone, save: false };
    }
    // In the app the phone is a player of its own: it stays the place to play until a pick.
    if (ownPlayer) {
      return { zone: BROWSER, why: 'own-player', save: false };
    }
    // 6. Nothing was ever stored: choose one (playing, paused, first) and store it at once.
    const zs = usableZones || Object.values(zMap).filter((z) => z && z.id !== BROWSER && playable(z));
    const best = zs.find((z) => z.transport === 'playing') || zs.find((z) => z.transport === 'paused') || zs[0];
    if (best) {
      return { zone: best.id, name: best.name, why: 'auto-pick', save: true, isGroup: !!(groupMemberIds(best).length || isGroupId(best.id)) };
    }
    return { zone: BROWSER, why: 'no-usable-zone', save: false };
  };
  window.pmZones = { resolve: resolveZone };
  // What the bar showed last (zone, song, artist), kept in this browser: until the node answers,
  // the bar shows it rather than "Zone" and "Nothing playing" (owner's recording: a second shell
  // that swapped to the real one). index.html draws it before this script runs.
  const barKept = () => { try { return JSON.parse(localStorage.getItem('pm.bar') || 'null') || {}; } catch { return {}; } };
  // (asked on every draw of the bar: the same words as last time read and write nothing)
  const barKeptLast = {};
  const resetBarKept = () => { for (const k of Object.keys(barKeptLast)) delete barKeptLast[k]; };
  const barZoneMatches = (zid) => { const saved = safeGetStorage('pm.zone'); return !saved || (!!zid && saved === zid); };
  const barKeep = (part) => { const key = Object.keys(part).join(); const said = JSON.stringify(part); if (barKeptLast[key] === said) return; barKeptLast[key] = said; const was = barKept(); const next = { ...was, ...part }; if (JSON.stringify(next) !== JSON.stringify(was)) { try { localStorage.setItem('pm.bar', JSON.stringify(next)); } catch { /* private window */ } } };
  const ensureZone = () => {
    if (!state.zonesSeen) return;
    const prevZone = state.zone;
    const zones = state.zones || {};
    const ch = state.zoneChoice;
    const storedZone = ch.zone || (!isBrowser() ? state.zone : '');
    const storedZoneName = storedZone && storedZone !== BROWSER && !isHereLabel(ch.name) ? ch.name : '';
    const storedGone = ch.gone || '';
    const res = resolveZone({
      phone: phoneRemoteMode(),
      ownPlayer: !!appPlatform(),
      zones,
      storedZone,
      storedZoneName,
      storedIsGroup: !!(storedZone && storedZone !== BROWSER && isGroupZone(storedZone)),
      storedGone,
      browserPicked: !!ch.browserPicked,
      browserIsPlaying: browserPlaying(),
      alongGroup: (state.along && state.along.zone && state.along.zone.id) || (state.hosting && state.hosting.zone && state.hosting.zone.id) || '',
      ownZone: (state.along && state.along.your_zone) || (state.hosting && state.hosting.your_zone) || state.alongHome || '',
      devOutputs: !!state.devOutputs,
      canPick: (z) => (state.devOutputs || !devOutput(z.output)) && zoneOpen(z) && !ownZoneHidden(z),
    });
    if (res.why === 'group-ended') {
      ch.zone = '';
      ch.name = '';
      ch.group = false;
      ch.gone = res.goneName;
      try {
        if (safeGetStorage('pm.zone') === storedZone) {
          resetBarKept();
          localStorage.removeItem('pm.zone');
          localStorage.removeItem('pm.zoneName');
          localStorage.setItem('pm.zoneGone', res.storeGone);
        }
        if (safeGetStorage('pm.zoneGroup') === storedZone) localStorage.removeItem('pm.zoneGroup');
      } catch {}
      state.zone = '';
    } else if (res.save && res.zone) {
      selectZone(res.zone, false, true);
    } else {
      state.zone = res.zone;
      if (res.why === 'stored' || res.why === 'stored-unavailable') {
        ch.browserPicked = false;
        ch.zone = res.zone;
        if (res.name && !isHereLabel(res.name)) ch.name = res.name;
        const zObj = zones[res.zone];
        if (res.why === 'stored' && zObj) {
          const isGrp = !!groupMemberIds(zObj).length;
          ch.group = isGrp;
          if (!isGrp && state.removedGroups) state.removedGroups.delete(res.zone);
          try {
            if (safeGetStorage('pm.zone') === res.zone) {
              if (isGrp) {
                if (safeGetStorage('pm.zoneGroup') !== res.zone) localStorage.setItem('pm.zoneGroup', res.zone);
              } else if (safeGetStorage('pm.zoneGroup') === res.zone) {
                localStorage.removeItem('pm.zoneGroup');
              }
            }
          } catch {}
        }
      } else if (res.why === 'gone-mark') {
        ch.gone = res.goneName;
      }
    }
    if (state.zone !== prevZone) queueShown();
  };
  const selectZone = (id, explicit = true, save = true) => {
    state.zone = id;
    const ch = state.zoneChoice;
    const prevChoice = ch.zone || '';
    ch.gone = '';
    if (explicit) {
      state.zonePicked = true;
      state.userZonePickSeq = (state.userZonePickSeq || 0) + 1;
    }
    const sz = state.zones && state.zones[id];
    const isGrp = !!(id && id !== BROWSER && (sz ? groupMemberIds(sz).length : (isGroupId(id) || (id === ch.zone && ch.group))));
    if (sz && !isGrp && state.removedGroups) state.removedGroups.delete(id);
    const rawName = id === BROWSER ? '' : ((sz && sz.name) || (id === ch.zone ? ch.name : '') || '');
    const zName = !isHereLabel(rawName) ? rawName : '';
    if (id === BROWSER) {
      if (explicit || !save) ch.browserPicked = true;
      if (save || explicit) {
        ch.zone = BROWSER;
        ch.name = '';
        ch.group = false;
      }
    } else {
      ch.browserPicked = false;
      ch.zone = id;
      ch.name = zName;
      ch.group = isGrp;
    }
    try {
      const prevSaved = safeGetStorage('pm.zone') || '';
      if (save && (explicit || prevSaved === prevChoice)) {
        resetBarKept();
        localStorage.removeItem('pm.zoneGone');
        localStorage.removeItem('pm.zoneName');
        localStorage.removeItem('pm.zoneGroup');
        localStorage.removeItem('pm.zonePicked');
        localStorage.setItem('pm.zone', id);
        if (prevSaved !== id) barKeep({ zone: id === BROWSER ? hereName() : zName, title: '', sub: '', transport: 'stopped' });
        if (id !== BROWSER && zName) localStorage.setItem('pm.zoneName', zName);
        if (id !== BROWSER && isGrp) localStorage.setItem('pm.zoneGroup', id);
        if (explicit && id === BROWSER) localStorage.setItem('pm.zonePicked', BROWSER);
      }
    } catch { /* storage unavailable */ }
  };
  let updateSetupPlayWhere = () => {};
  const renderZoneName = () => {
    if (!isBrowser() && typeof clearPreload === 'function') clearPreload();
    const z = currentZone();
    if (z && state.zonesSeen) {
      if (barZoneMatches(z.id)) barKeep({ zone: z.name });
      if (z.id !== BROWSER && z.id === state.zone && z.id === state.zoneChoice.zone && !isHereLabel(z.name)) {
        state.zoneChoice.name = z.name;
        try { if (safeGetStorage('pm.zone') === z.id && safeGetStorage('pm.zoneName') !== z.name) localStorage.setItem('pm.zoneName', z.name); } catch {}
      }
    }
    else if (!z && state.zonesSeen && state.zoneChoice.gone && !state.zone && barZoneMatches('')) barKeep({ zone: '' });
    const unavail = !z && state.zonesSeen && state.zone && !isBrowser();
    const gone = !z && state.zonesSeen && !state.zone && !!state.zoneChoice.gone;
    const name = (!state.zonesSeen && !state.zonePicked && barKept().zone) || (z ? z.name : gone ? 'Pick a zone' : unavail ? (state.zoneChoice.name ? `${state.zoneChoice.name} (unavailable)` : 'Zone (unavailable)') : 'Zone');
    wordsIn($('#zonename'), name); $('#zonebtn').setAttribute('aria-label', gone ? 'No zone selected: choose where to play' : `Playing on ${name}: choose where to play`); $('#zonebtn').title = gone ? 'Choose where to play' : `Playing on ${name}`;
    syncVolumeSliders(z); maybeRedrawVolPop();
    updateSetupPlayWhere();
  };
  // ---- One volume, one source (TASK-volume-one-source) ----
  // Every slider for a zone reads the same thing: the level the node read back from the output
  // (`z.volume`, dB or percent on the output's own scale, with its mute), This browser its own
  // audio element. `value` is null while the node hasn't read it: nothing is made up.
  // In the Android app the page's own player has no gain of its own (audio.volume stays 1): its
  // slider is Android's media volume, which the phone's volume keys move too. The app says it
  // (`window.pmDesktop.mediaVolume`, `pmdesktop:mediavolume`) and sets it
  // (`OdeionAndroid.setMediaVolume`), and learns which zone the page controls for the system's
  // media controls (`OdeionAndroid.controlling`).
  const appVolume = () => !!(window.pmDesktop && window.OdeionAndroid);
  const appMediaVolume = () => (appVolume() && typeof window.pmDesktop.mediaVolume === 'number' ? window.pmDesktop.mediaVolume : null);
  let appZoneSaid = null;
  const tellAppZone = (id) => { if (!window.OdeionAndroid || id === appZoneSaid) return; appZoneSaid = id; try { window.OdeionAndroid.controlling(id); } catch { /* the app's side is gone */ } };
  let _volWritable = null;
  const browserVolumeWritable = () => {
    if (_volWritable !== null) return _volWritable;
    if (typeof window.__pmForceVolReadOnly === 'boolean') return (_volWritable = !window.__pmForceVolReadOnly);
    const ua = navigator.userAgent || '';
    if (/iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return (_volWritable = false);
    try {
      const before = audioEl.volume;
      audioEl.volume = before === 0.5 ? 0.4 : 0.5;
      _volWritable = audioEl.volume !== before;
      audioEl.volume = before;
    } catch { _volWritable = true; }
    return _volWritable;
  };
  const isGroupId = (id) => /^(?:(?:sonos|bluos|heos)-)?group:/.test(String(id || ''));
  const groupMemberIds = (z) => {
    if (!z || !z.output) return [];
    const m = /^(?:(?:sonos|bluos|heos)-)?group:(.+)$/.exec(z.output);
    return m ? m[1].split('+').filter(Boolean) : [];
  };
  const groupMemberZones = (z) => {
    const ids = groupMemberIds(z);
    if (!ids.length) return [];
    const all = Object.values(state.zones || {});
    return ids.map((oid) => all.find((mz) => mz.id !== z.id && mz.output === oid)).filter(Boolean);
  };
  const zoneVolume = (z) => {
    if (!z) return null;
    if (z.id === BROWSER && appVolume() && state.natOn) return window.pmDesktop.phoneVolume || null;
    if (z.id === BROWSER && appVolume()) return { kind: 'percent', min: 0, max: 100, step: 1, value: appMediaVolume(), muted: !!audio.muted };
    if (z.id === BROWSER) {
      if (!browserVolumeWritable()) return null;
      return { kind: 'db', min: -60, max: 0, step: 1, value: Math.max(-60, Math.round(20 * Math.log10(audio.volume || 0.001))), muted: !!audio.muted };
    }
    const out = (state.outputs || []).find((o) => o.id === z.output);
    const hv = out && out.caps && out.caps.hw_volume;
    const hk = typeof hv === 'string' ? hv : hv && hv.kind;
    const v = z.volume || null;
    // No level yet and no output list to say the scale (a listener never gets one): a plain 0–100
    // slider still lets them set a level; the owner's bar waits for the list instead
    const kind = v && v.percent != null ? 'percent' : v && v.db != null ? 'db' : hk === 'db' ? 'db' : hk === 'percent' ? 'percent' : (!state.outputs && !isOwner()) ? 'percent' : null;
    if (!kind) return null;
    if (kind === 'percent') return { kind, min: 0, max: 100, step: 1, value: v && v.percent != null ? v.percent : null, muted: !!(v && v.muted) };
    const r = hk === 'db' && hv && typeof hv === 'object' ? hv : { min: -60, max: 0, step: 1 };
    return { kind, min: r.min, max: r.max, step: r.step || 1, value: v && v.db != null ? Math.min(r.max, Math.max(r.min, v.db)) : null, muted: !!(v && v.muted) };
  };
  const volAttrsHtml = (r) => (r ? `min="${r.min}" max="${r.max}" step="${r.step}" value="${r.value == null ? r.min : r.value}"` : 'min="-60" max="0" step="1" value="-60"');
  // A zone id inside an attribute selector (no CSS.escape: ui-smoke's jsdom has none)
  const cssStr = (v) => String(v).replace(/["\\]/g, '\\$&').replace(/[\n\r\f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `);
  const levelText = (r) => (!r ? '' : r.muted ? 'Muted' : r.value == null ? 'Level unknown' : r.kind === 'percent' ? `${Math.round(r.value)} %` : `${Math.round(r.value)} dB`);
  // A slider shows the zone's level; one being dragged is left alone until it is let go
  const volApplied = new WeakMap();
  const applyVol = (el, r) => {
    if (!el || !r || el.dataset.dragging) return;
    const min = String(r.min); const max = String(r.max); const step = String(r.step);
    const val = String(r.value == null ? r.min : r.value);
    const unk = r.value == null; const muted = !!r.muted;
    const vt = levelText(r);
    let fill = false;
    const prevVal = el.value;
    const stepChanged = el.step !== step;
    if (el.min !== min) { el.min = min; fill = true; }
    if (el.max !== max) { el.max = max; fill = true; }
    if (stepChanged) { el.step = step; if (el.value !== prevVal) fill = true; }
    if (el.classList.contains('unknown') !== unk) el.classList.toggle('unknown', unk);
    if (el.classList.contains('muted') !== muted) el.classList.toggle('muted', muted);
    const last = volApplied.get(el);
    if (el.value !== val && (stepChanged || !last || last.val !== val || el.value !== last.snap)) {
      el.value = val;
      volApplied.set(el, { val, snap: el.value });
      fill = true;
    } else if (fill || !last) {
      volApplied.set(el, { val, snap: el.value });
    }
    if (el.getAttribute('aria-valuetext') !== vt) el.setAttribute('aria-valuetext', vt);
    if (fill || !el.style.getPropertyValue('--fill')) setFill(el);
  };
  const volSliders = (z) => { const els = new Set(); if (z.id === state.zone) for (const el of [$('#vol'), $('#npvol'), $('#volpopvol')]) if (el) els.add(el); for (const el of $$(`[data-zvol="${cssStr(z.id)}"]`)) els.add(el); return [...els]; };
  const syncVolumeSliders = (z, except) => {
    if (!z) return;
    if (z.id === state.zone) tellAppZone(z.id);
    // The bar's Mute (beside its slider, from 1280 px) is the playing zone's
    if (z.id === state.zone) { const bm = $('#barmute'); if (bm && bm.getAttribute('data-volmute') !== z.id) bm.setAttribute('data-volmute', z.id); }
    // The owner's output list says the scale (and whether there is a volume at all); asked once
    if (z.id !== BROWSER && isOwner() && !state.outputs && !state.outputsP) state.outputsP = api('GET', '/outputs').then((o) => { state.outputs = o; for (const cur of Object.values(state.zones || {})) syncVolumeSliders(cur); maybeRedrawVolPop(); }).catch(() => {}).finally(() => { state.outputsP = null; });
    const r = zoneVolume(z);
    const hasPopVol = !!(r || (typeof groupMemberZones === 'function' && groupMemberZones(z).some((mz) => zoneVolume(mz))));
    if (z.id === state.zone) {
      const pl = $('.player');
      pl.classList.toggle('novol', !hasPopVol);
      pl.classList.toggle('novol-slider', !r && hasPopVol);
    }
    {
      const muted = r ? !!r.muted : (z.id === BROWSER ? !!audio.muted : !!(z.volume && z.volume.muted));
      for (const b of $$(`[data-volmute="${cssStr(z.id)}"]`)) { const m = String(muted); if (b.getAttribute('aria-pressed') !== m) { b.setAttribute('aria-pressed', m); b.title = muted ? 'Unmute' : 'Mute'; } }
    }
    if (r) {
      for (const el of volSliders(z)) if (el !== except) applyVol(el, r);
      // (asked on every event of the zone: the same level and mute as shown write nothing)
      const words = levelText(r); for (const t of $$(`[data-vollevel="${cssStr(z.id)}"]`)) if (t.textContent !== words) t.textContent = words;
    }
  };
  const VOL_THROTTLE_MS = 150;
  const volQueue = new Map();
  const mutePending = new Map(); let muteSeq = 0; const MUTE_MS = 15000; const VOL_MS = 15000;
  // The volume to show when the node sends a zone's state. While a level set here is on its way the volume stays as it is
  // (the node's comes once that is done); while only a mute is on its way just the mute stays, the level is the node's
  const volShown = (zid, prev, next) => {
    const q = volQueue.get(zid); const mp = mutePending.get(zid);
    if (mp && next) { mp.was = !!next.muted; mp.none = false; }
    if (q && (q.busy || q.pending || q.timer)) { q.lastSuppressedVol = next; return prev; }
    return withMute(zid, next);
  };
  const withMute = (zid, vol) => { const mp = mutePending.get(zid); return mp && vol ? { ...vol, muted: mp.m } : vol; };
  const flushZoneVol = async (zid) => {
    const q = volQueue.get(zid);
    if (!q || q.busy || !q.pending) return;
    clearTimeout(q.timer); q.timer = null;
    const { z, body, sentObj } = q.pending;
    q.pending = null;
    q.busy = true;
    q.lastSentAt = Date.now();
    q.lastSuppressedVol = undefined;
    const cut = new AbortController(); const why = cut.signal.why = new Error('The node didn’t answer in time.');
    const limit = setTimeout(() => cut.abort(why), VOL_MS);
    try {
      if (state.bumpZonesSeq) state.bumpZonesSeq();
      await api('POST', `/zones/${encodeURIComponent(zid)}/volume`, { volume: body }, { signal: cut.signal });
      if (state.bumpZonesSeq) state.bumpZonesSeq();
      q.rollbackVol = sentObj;
      if (!q.pending) {
        q.rollbackVol = undefined;
        if (q.lastSuppressedVol !== undefined) {
          const liveZ = (state.zones && state.zones[zid]) || z;
          liveZ.volume = withMute(zid, q.lastSuppressedVol);
          q.lastSuppressedVol = undefined;
          syncVolumeSliders(liveZ);
        }
      }
    } catch (e) {
      if (!q.pending) {
        const liveZ = (state.zones && state.zones[zid]) || z;
        // (only the level goes back: a mute pressed meanwhile is newer than what is kept here)
        if (q.rollbackVol !== undefined) liveZ.volume = q.rollbackVol && { ...q.rollbackVol, muted: !!(liveZ.volume && liveZ.volume.muted) };
        else if (q.lastSuppressedVol !== undefined) liveZ.volume = withMute(zid, q.lastSuppressedVol);
        q.rollbackVol = undefined;
        q.lastSuppressedVol = undefined;
        syncVolumeSliders(liveZ);
      }
      toast(e.message, 'error');
    } finally {
      clearTimeout(limit);
      q.busy = false;
      if (q.pending) {
        const wait = Math.max(0, VOL_THROTTLE_MS - (Date.now() - q.lastSentAt));
        if (wait === 0) flushZoneVol(zid);
        else q.timer = setTimeout(() => flushZoneVol(zid), wait);
      }
    }
  };
  const setZoneVol = async (z, value, from, flushNow = true) => {
    const r = zoneVolume(z); if (!r) return;
    const clamped = Math.min(r.max, Math.max(r.min, Number(value)));
    if (z.id === BROWSER && appVolume() && state.natOn) {
      const nextV = r.kind === 'percent' ? Math.round(clamped) : clamped;
      const pv = window.pmDesktop.phoneVolume;
      if (pv) { window.pmDesktop.phoneVolume = { ...pv, value: nextV }; syncVolumeSliders(z, from); }
      try { window.OdeionAndroid.setMediaVolume(nextV, r.kind); } catch { /* the app's side is gone */ }
      return;
    }
    if (z.id === BROWSER && appVolume()) { const p = Math.round(clamped); audio.volume = 1; window.pmDesktop.mediaVolume = p; try { window.OdeionAndroid.setMediaVolume(p); } catch { /* the app's side is gone */ } syncVolumeSliders(z, from); return; }
    if (z.id === BROWSER) { audio.volume = Math.pow(10, clamped / 20); syncVolumeSliders(z, from); return; }
    const body = r.kind === 'percent' ? { percent: Math.round(clamped) } : { db: clamped };
    // Shown as set until the node's read-back arrives (its zone event syncs every slider);
    // coalesce rapid drags so at most one request is in flight per zone without dropping the final level.
    let q = volQueue.get(z.id);
    if (!q) { q = { busy: false, pending: null, timer: null, lastSentAt: 0, rollbackVol: undefined, lastSuppressedVol: undefined }; volQueue.set(z.id, q); }
    if (q.rollbackVol === undefined && !q.busy && !q.pending) q.rollbackVol = z.volume;
    q.lastSuppressedVol = undefined;
    const sentObj = { ...(z.volume || {}), ...body };
    z.volume = sentObj;
    syncVolumeSliders(z, from);
    q.pending = { z, body, sentObj };
    if (flushNow && !q.busy) {
      await flushZoneVol(z.id);
      return;
    }
    if (!q.busy && !q.timer) {
      const wait = Math.max(0, VOL_THROTTLE_MS - (Date.now() - q.lastSentAt));
      q.timer = setTimeout(() => flushZoneVol(z.id), wait);
    }
  };
  const setZoneMute = async (z, m) => {
    if (!z) return;
    // (the app's player: shown at once, as a node zone's, so a second quick tap unmutes. The app's
    // read-back after a change, `pmdesktop:mediavolume`, corrects it. The call itself only posts a
    // message, it never fails here)
    if (z.id === BROWSER && appVolume() && state.natOn) {
      const pv = window.pmDesktop.phoneVolume;
      if (pv) { window.pmDesktop.phoneVolume = { ...pv, muted: m }; syncVolumeSliders(z); }
      try { window.OdeionAndroid.setMediaVolume(m, 'mute'); } catch { /* the app's side is gone */ }
      return;
    }
    if (z.id === BROWSER) { audio.muted = m; syncVolumeSliders(z); return; }
    const now = () => (state.zones && state.zones[z.id]) || z;
    // (`was`: what the node has, for a press that fails. The last press decides what is shown)
    const before = mutePending.get(z.id); const v0 = now().volume; const tok = ++muteSeq;
    mutePending.set(z.id, { tok, m, was: before ? before.was : !!(v0 && v0.muted), none: before ? before.none : !v0 });
    const show = (muted) => {
      const cur = now(); cur.volume = { ...(cur.volume || {}), muted }; syncVolumeSliders(cur);
      const q = volQueue.get(z.id); if (q && q.lastSuppressedVol) q.lastSuppressedVol = { ...q.lastSuppressedVol, muted };
    };
    show(m);
    // (without an answer it ends too: until then the node's own mute is not shown)
    const cut = new AbortController(); const why = cut.signal.why = new Error('The node didn’t answer in time.');
    const limit = setTimeout(() => cut.abort(why), MUTE_MS);
    try {
      if (state.bumpZonesSeq) state.bumpZonesSeq();
      await api('POST', `/zones/${encodeURIComponent(z.id)}/volume`, { volume: { mute: m } }, { signal: cut.signal });
      const mp = mutePending.get(z.id);
      if (mp && mp.tok !== tok) { mp.was = m; mp.none = false; } else { mutePending.delete(z.id); show(m); }
      if (state.bumpZonesSeq) state.bumpZonesSeq();
    } catch (e) {
      const mp = mutePending.get(z.id);
      if (mp && mp.tok === tok) {
        mutePending.delete(z.id); show(mp.was);
        if (mp.none) { const cur = now(); cur.volume = null; syncVolumeSliders(cur); }
      }
      toast(e.message, 'error');
    } finally { clearTimeout(limit); }
  };
  // Android's media volume changed (a key, the panel, the slider): every slider of the page's own
  // player follows; it never keeps a gain of its own
  window.addEventListener('pmdesktop:mediavolume', () => { if (audio.volume !== 1) audio.volume = 1; syncVolumeSliders(browserState()); });
  const bindVolSlider = (el, zoneOf) => {
    if (!el) return;
    let touchDrag = null;
    let dragZoneId = null;
    let dragClearTimer = null;
    let touchHandledUntil = 0;
    let touchRestoreVal = null;
    const updateLabels = (z, val) => {
      setFill(el);
      const r = zoneVolume(z); if (!r) return;
      const now = levelText({ ...r, value: Number(val), muted: false });
      el.classList.remove('unknown'); el.setAttribute('aria-valuetext', now);
      for (const t of $$(`[data-vollevel="${cssStr(z.id)}"]`)) t.textContent = now;
    };
    const done = (keepMark = false) => { if (!keepMark) delete el.dataset.dragging; touchDrag = null; };
    el.addEventListener('pm-drag-cancel', () => {
      clearTimeout(dragClearTimer); dragClearTimer = null;
      dragZoneId = null;
      const syncBack = !touchDrag || touchDrag.axis !== 'x';
      if (touchDrag && touchDrag.axis !== 'x') { el.value = String(touchDrag.startVal); setFill(el); }
      done();
      if (syncBack) syncVolumeSliders(zoneOf());
    });
    const guardFarTouch = () => el.id === 'npvol' || el.id === 'volpopvol' || !!el.closest('#volpop');
    const guardScrollTouch = () => el.hasAttribute('data-zvol');
    const farFromThumb = (clientX) => {
      const min = Number(el.min); const max = Number(el.max); const step = Number(el.step) || 1;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) return null;
      const startVal = Number(el.value);
      const curFrac = (startVal - min) / (max - min);
      const tapFrac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      if (Math.abs(tapFrac - curFrac) * rect.width <= 24) return null;
      return { startVal, relVal: startVal, min, max, step, width: rect.width };
    };
    const beginGuardDrag = (clientX, clientY, pointerId) => {
      const z = zoneOf(); if (!z) return false;
      const g = farFromThumb(clientX);
      if (!g) return false;
      touchDrag = { kind: 'far', startX: clientX, startY: clientY, pointerId, zoneId: z.id, ...g, axis: null };
      return true;
    };
    el.addEventListener('touchstart', (e) => {
      if (!guardFarTouch() || guardScrollTouch()) return;
      if (e.touches.length !== 1) { if (touchDrag) { el.value = String(touchDrag.startVal); setFill(el); done(); } return; }
      if (beginGuardDrag(e.touches[0].clientX, e.touches[0].clientY, null)) e.preventDefault();
    }, { passive: false });
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      clearTimeout(dragClearTimer); dragClearTimer = null;
      touchHandledUntil = 0; touchRestoreVal = null;
      const z = zoneOf();
      dragZoneId = z ? z.id : null;
      el.dataset.dragging = dragZoneId || '1';
      if (e.pointerType !== 'touch' || !e.isPrimary) return;
      if (guardFarTouch() && (touchDrag || beginGuardDrag(e.clientX, e.clientY, e.pointerId))) {
        if (touchDrag.pointerId == null) touchDrag.pointerId = e.pointerId;
        if (!guardScrollTouch()) {
          e.preventDefault();
          try { el.setPointerCapture(e.pointerId); } catch {}
        }
        return;
      }
      if (guardScrollTouch() && z) {
        touchDrag = { kind: 'scroll', startX: e.clientX, startY: e.clientY, startVal: Number(el.value), pointerId: e.pointerId, zoneId: z.id, axis: null };
      }
    });
    el.addEventListener('pointermove', (e) => {
      if (!touchDrag) return;
      if (touchDrag.pointerId == null) touchDrag.pointerId = e.pointerId;
      else if (e.pointerId !== touchDrag.pointerId) return;
      const z = zoneOf();
      if (!z || z.id !== touchDrag.zoneId) { el.value = String(touchDrag.startVal); setFill(el); done(); maybeRedrawNp(); return; }
      const dx = e.clientX - touchDrag.startX;
      const dy = e.clientY - touchDrag.startY;
      if (!touchDrag.axis && (Math.abs(dx) >= 6 || Math.abs(dy) >= 6)) {
        touchDrag.axis = Math.abs(dy) > Math.abs(dx) ? 'y' : 'x';
        if (touchDrag.kind === 'scroll' && touchDrag.axis === 'y') {
          el.value = String(touchDrag.startVal); setFill(el);
        } else if (touchDrag.kind === 'far' && touchDrag.axis === 'x' && guardScrollTouch()) {
          try { el.setPointerCapture(e.pointerId); } catch {}
        }
      }
      if (touchDrag.kind !== 'far' || touchDrag.axis !== 'x') return;
      const raw = touchDrag.startVal + (dx / touchDrag.width) * (touchDrag.max - touchDrag.min);
      const snapped = touchDrag.min + Math.round((raw - touchDrag.min) / touchDrag.step) * touchDrag.step;
      const clamped = Math.max(touchDrag.min, Math.min(touchDrag.max, snapped));
      touchDrag.relVal = clamped;
      if (Number(el.value) !== clamped) {
        el.value = String(clamped);
        updateLabels(z, clamped);
        setZoneVol(z, clamped, el, false);
      }
    });
    const maybeRedrawNp = () => {
      if (el.id === 'npvol' && !$('#nowplaying').hidden && (state.npNeedsRedraw || (typeof npOnSong === 'function' && !npOnSong()))) renderNowPlaying();
      if (el.closest('#volpop')) maybeRedrawVolPop();
    };
    const scheduleClear = () => { dragClearTimer = setTimeout(() => { delete el.dataset.dragging; dragZoneId = null; syncVolumeSliders(zoneOf()); maybeRedrawNp(); }, 100); };
    // Let go: the slider catches up with the zone (after `change`, which follows the pointer)
    const letGo = (e) => {
      if (touchDrag && touchDrag.kind === 'scroll') {
        if (e && touchDrag.pointerId != null && e.pointerId !== touchDrag.pointerId) return;
        const blocked = touchDrag.axis === 'y' || (e && e.type === 'pointercancel');
        const restore = String(touchDrag.startVal);
        done(true);
        if (blocked) {
          touchRestoreVal = restore;
          touchHandledUntil = Date.now() + 250;
          el.value = restore; setFill(el);
        }
        scheduleClear();
        return;
      }
      if (touchDrag) {
        if (e && touchDrag.pointerId != null && e.pointerId !== touchDrag.pointerId) return;
        const moved = touchDrag.axis === 'x';
        // (the panel took the finger to scroll after its first few px sideways: the level goes back to where it was)
        const scrolled = !!e && e.type === 'pointercancel' && guardScrollTouch();
        const val = moved && !scrolled ? String(touchDrag.relVal) : String(touchDrag.startVal);
        const dz = touchDrag.zoneId;
        touchRestoreVal = val;
        touchHandledUntil = Date.now() + 250;
        el.value = val; setFill(el);
        done(true);
        const z = zoneOf();
        if (moved && z && z.id === dz) setZoneVol(z, val, el, true);
        scheduleClear();
        return;
      }
      done(true);
      scheduleClear();
    };
    el.addEventListener('pointerup', letGo); el.addEventListener('pointercancel', letGo);
    el.addEventListener('input', () => {
      const z = zoneOf();
      if (!touchDrag && Date.now() < touchHandledUntil && touchRestoreVal != null) { el.value = touchRestoreVal; setFill(el); return; }
      if (touchDrag) {
        if (touchDrag.kind === 'scroll') {
          if (touchDrag.axis === 'y') { el.value = String(touchDrag.startVal); setFill(el); return; }
        } else {
          if (touchDrag.axis !== 'x' || !z || z.id !== touchDrag.zoneId) { el.value = String(touchDrag.startVal); setFill(el); return; }
          el.value = String(touchDrag.relVal);
        }
      }
      if (dragZoneId && z && z.id !== dragZoneId) return;
      if (z) updateLabels(z, el.value);
    });
    el.addEventListener('change', () => {
      clearTimeout(dragClearTimer); dragClearTimer = null;
      const z = zoneOf();
      const expectedZone = dragZoneId;
      dragZoneId = null;
      if (!touchDrag && Date.now() < touchHandledUntil) {
        if (touchRestoreVal != null) { el.value = touchRestoreVal; setFill(el); }
        done(); maybeRedrawNp(); return;
      }
      if (touchDrag && touchDrag.kind === 'scroll' && touchDrag.axis === 'y') { el.value = String(touchDrag.startVal); setFill(el); done(); maybeRedrawNp(); return; }
      if (touchDrag && touchDrag.kind === 'far' && (touchDrag.axis !== 'x' || !z || z.id !== touchDrag.zoneId)) { el.value = String(touchDrag.startVal); setFill(el); done(); maybeRedrawNp(); return; }
      done();
      if (z && (!expectedZone || z.id === expectedZone)) setZoneVol(z, el.value, el, true);
      else if (z) syncVolumeSliders(z);
      maybeRedrawNp();
    });
  };
  const volPop = () => $('#volpop');
  const closeVolPop = (fromBack) => {
    const vp = volPop(); if (!vp || vp.hidden) return;
    const had = focusWasIn(vp);
    vp.hidden = true; $('#scrim').hidden = true; $('#volbtn').setAttribute('aria-expanded', 'false');
    const k = transients.indexOf(volTr); if (k >= 0) transients.splice(k, 1);
    if (fromBack !== true) popTransient();
    focusBack(had, $('#volbtn'));
  };
  const volTr = { open: () => !volPop().hidden, close: closeVolPop };
  // Where the bar has no room for the slider: the volume button opens this, the zone's one slider
  // What the open popover shows: its zone and scale (a redraw would drop the slider being moved)
  const volPopZoneName = (z) => (z ? z.name : (!state.zonesSeen && barKept().zone) || (state.zone && state.zoneChoice.name) || 'Zone');
  const volPopKey = () => { const z = currentZone(); const r = zoneVolume(z); const gm = groupMemberZones(z).map((m) => m.id).join(','); return `${z ? `${z.id}|${z.name}` : `:${state.zonesSeen ? 1 : 0}:${state.zone || ''}|${volPopZoneName(z)}`}|${r ? r.kind : ''}|${gm}`; };
  const maybeRedrawVolPop = () => { const vp = volPop(); if (vp && !vp.hidden && vp.dataset.drawn !== volPopKey() && !$('[data-dragging]', vp)) drawVolPop(); };
  const drawVolPop = () => {
    const vp = volPop(); const z = currentZone(); const r = zoneVolume(z); vp.dataset.drawn = volPopKey();
    const members = groupMemberZones(z).map((mz) => ({ mz, mr: zoneVolume(mz) })).filter((x) => x.mr);
    const memberHtml = members.length ? `<div class="volpop-members"><div class="pop-title">Group members</div>${members.map(({ mz, mr }) => `<div class="volpop-subrow"><span class="volpop-subname">${esc(mz.name)}</span><div class="volpop-row"><button class="icon-btn" data-volmute="${esc(mz.id)}" aria-pressed="${!!mr.muted}" title="${mr.muted ? 'Unmute' : 'Mute'}" aria-label="Mute ${esc(mz.name)}">${icon('volume')}</button><input type="range" data-zvol="${esc(mz.id)}" ${volAttrsHtml(mr)} aria-label="Volume of ${esc(mz.name)}"><span class="vol-level" data-vollevel="${esc(mz.id)}">${esc(levelText(mr))}</span></div></div>`).join('')}</div>` : '';
    const iosNote = !z
      ? (!state.zonesSeen ? 'Still connecting to the node. Try again in a moment.' : !state.zone ? 'Pick a zone to play.' : 'That zone isn’t available right now.')
      : z.id === BROWSER && !appVolume() && !browserVolumeWritable() ? 'Use the volume buttons on your device.' : 'This zone sets its volume on the device.';
    vp.innerHTML = `<div class="pop-title">Volume · ${esc(volPopZoneName(z))}</div>` + (r && z
      ? `<div class="volpop-row"><button class="icon-btn" data-volmute="${esc(z.id)}" aria-pressed="${!!r.muted}" title="${r.muted ? 'Unmute' : 'Mute'}" aria-label="Mute">${icon('volume')}</button><input type="range" id="volpopvol" ${volAttrsHtml(r)} aria-label="Volume of ${esc(z.name)}"><span class="vol-level" data-vollevel="${esc(z.id)}">${esc(levelText(r))}</span></div>${memberHtml}`
      : (members.length ? memberHtml : `<p class="qp-note">${iosNote}</p>`));
    const el = $('#volpopvol', vp); if (el) { applyVol(el, r); bindVolSlider(el, currentZone); }
    members.forEach(({ mz, mr }) => {
      const sel = $(`[data-zvol="${cssStr(mz.id)}"]`, vp);
      if (sel) { applyVol(sel, mr); bindVolSlider(sel, () => state.zones[mz.id]); }
    });
    $$('[data-volmute]', vp).forEach((m) => { m.onclick = () => { const tz = m.dataset.volmute === BROWSER ? browserState() : state.zones[m.dataset.volmute]; if (tz) setZoneMute(tz, m.getAttribute('aria-pressed') !== 'true'); }; });
  };
  const openVolPop = () => {
    closePop(); closeJobPop(); closeQPanel(); drawVolPop();
    volPop().hidden = false; $('#scrim').hidden = false; $('#volbtn').setAttribute('aria-expanded', 'true');
    transients.push(volTr); pushTransient();
    const el = $('#volpopvol'); if (el) el.focus();
  };
  bindVolSlider($('#vol'), currentZone);
  { const bm = $('#barmute'); if (bm) bm.onclick = () => setZoneMute(currentZone(), bm.getAttribute('aria-pressed') !== 'true'); }
  // The window made narrower than 1280 px (1600 px while the files job chip shows, app.css): the bar's
  // slider and its Mute give way to the volume button, and come back wider. A focus on one moves to the
  // other (the button, or the slider), not to the page. The control last focused is kept, since the
  // browser may drop a focus on a control it hides before the width change is told (as Now playing does
  // for its controls and the bar's); a focus or a press anywhere else forgets it
  {
    const slot = $('.player .volume'); const vb = $('#volbtn'); let last = null;
    const ours = (el) => !!el && (el === vb || slot.contains(el));
    if (slot && vb) {
      document.addEventListener('focusin', (e) => { last = ours(e.target) ? e.target : null; });
      document.addEventListener('pointerdown', () => { last = null; }, true);
      for (const el of [slot, vb]) el.addEventListener('focusout', (e) => { if (e.relatedTarget || e.target.getClientRects().length) last = null; });
    }
    const swap = () => {
      const a = document.activeElement;
      // The volume popover open as its button goes: it and its scrim close. Wider, the bar's own slider
      // and Mute show, and a focus in the popover or on its button moves to them; under 760 px beside a
      // files job's chip (the volume is then in Now playing), it moves to the chip. (The whole bar gone,
      // under 900 px with Now playing open: barGone closes it, to Now playing's twin. A phone keeps it,
      // as its sheet)
      const seen = (e) => !!e && e.getClientRects().length > 0;
      const vp = volPop(); const chip = $('#jobchip');
      if (shellMode() === 'desktop' && vp && !vp.hidden && !seen(vb) && seen(vb.closest('.player')) && (seen(slot) || seen(chip))) {
        const was = a && vp.contains(a) ? a : (a === vb || ((!a || a === document.body) && last === vb)) ? vb : null;
        const to = !was ? null : !seen(slot) ? chip : was.closest('[data-volmute]') ? $('#barmute') : $('#vol');
        closeVolPop(); last = null;
        if (seen(to)) to.focus({ preventScroll: true });
        return;
      }
      const from = a && a !== document.body ? a : last; last = null;
      if (!ours(from) || seen(from)) return;
      // (none of them left, under 760 px beside the chip: the focus goes to the chip; not on a phone,
      // where the open popover is a sheet over it)
      const to = [from === vb ? $('#vol') : vb, shellMode() === 'desktop' && chip].find(seen);
      if (to) to.focus({ preventScroll: true });
    };
    if (slot && vb && window.matchMedia) for (const q of ['(max-width: 759px)', '(max-width: 1279px)', '(max-width: 1599px)']) { const mq = matchMedia(q); if (mq.addEventListener) mq.addEventListener('change', swap); }
    // (between 1280 and 1599 px a files job's chip coming or going swaps them too, with no width change;
    // each job update sets the chip's hidden again, so only a real change counts, or last would go)
    const chip = $('#jobchip');
    if (slot && vb && chip && window.MutationObserver) { let was = chip.hidden; new MutationObserver(() => { if (chip.hidden !== was) { was = chip.hidden; swap(); } }).observe(chip, { attributes: true, attributeFilter: ['hidden'] }); }
  }
  // A queue URI the browser can play directly: TIDAL tracks go through the node's proxy.
  const streamUrlFor = (uri) => { const local = /^track:(\d+)$/.exec(uri || ''); if (local) return `/v1/library/tracks/${local[1]}/file${tokenQ()}`; if (ytOf(uri)) return ytStreamHere() && ytEnabledHere() ? `/v1/sources/youtube/stream/${ytOf(uri)}${tokenQ()}` : null; const m = /^(tidal|qobuz|soundcloud|bandcamp|deezer|jamendo|audius|archive|subsonic|jellyfin|plex|podcasts|radio):track:([A-Za-z0-9._-]+)$/.exec(uri || ''); if (m) return `/v1/sources/${m[1]}/stream/${m[2]}${tokenQ()}`; return /^https?:/.test(uri || '') ? uri : null; };
  // Source tracks (TIDAL, archive…) as queue items for the current zone.
  // `o.shuffle` (a page's Play or Shuffle): the queue is loaded with that mode (see playTracks)
  const needZone = (zid, { play = false, gen = navGen, ref = null, opener } = {}) => {
    if (!state.zonesSeen) {
      if (play && zid && zid !== BROWSER) return true;
      if (ref) ref.zoneRefused = true;
      toast('Still connecting to the node. Try again in a moment.');
      return false;
    }
    if (state.zones[zid]) return true;
    if (ref) ref.zoneRefused = true;
    toast(zid ? 'That zone isn’t available right now' : 'Pick a zone to play');
    if (zonePop.hidden && gen === navGen) openZonePop(opener || (!overlay.hidden ? '#npzone' : '#zonebtn'));
    return false;
  };
  // How many of these a node zone leaves out: YouTube's player lives in this page, it can't send audio
  // to the node's zones (unless yt-dlp is on). None on This browser
  const ytLeftOut = (qitems, o) => (onBrowser(o) || (state.sources || []).some((x) => x.id === 'youtube' && x.enabled !== false && /zones/.test(x.status)) ? 0 : qitems.filter((q) => ytOf(q.uri)).length);
  // (true once in, false when nothing started or it failed and said so, as playTracks)
  const playSourceItems = async (qitems, replace = true, at = 'end', o = {}) => {
    const gen = o.gen ?? navGen;
    if (!qitems.length) return false;
    if (ytLeftOut(qitems, o)) {
      const rest = qitems.filter((q) => !ytOf(q.uri));
      if (!rest.length) {
        showMenu(document.activeElement && document.activeElement !== document.body ? document.activeElement : $('#zonebtn'), [{ title: `YouTube plays only ${hereOnly()}` }, { label: `Play ${hereOnly()}`, icon: 'zone', run: () => { selectZone(BROWSER, true); renderZoneName(); renderBar(); refreshQueue(); playSourceItems(qitems, replace, at, { ...o, turn: undefined, mode: undefined, ask: undefined, quiet: undefined }); } }]);
        return false;
      }
      toast(`${countOf(qitems.length - rest.length, 'YouTube items')} left out: YouTube plays only ${hereOnly()}`);
      qitems = rest;
    }
    const zid = zoneOf(o);
    if (!onBrowser(o) && !needZone(zid, { play: true, gen, ref: o.ref })) return false;
    // (the press is a change asked for its zone; a new queue on This browser whose songs came after a later
    // press starts nothing, as playTracks)
    { const z = onBrowser(o) ? BROWSER : zid; const a = ownAsk(o, z); if ((replace || at === 'now') && a && z === BROWSER && !lastAsked(BROWSER, a)) return false; if (!a) askQueue(z, !replace && at !== 'now'); }
    if (onBrowser(o)) {
      const bitems = qitems.map((q, k) => ({ id: Date.now() + k, uri: q.uri, track_id: q.track_id ?? trackIdOf(q), artists: q.artists, page: q.page || null, ep_id: q.ep_id || null, resume_ms: q.resume_ms || 0, stream: streamUrlFor(q.uri) || q.uri, title: q.title, artist: q.artist, album: q.album, album_id: q.album_id || null, duration_ms: q.duration_ms, image: q.image || null }));
      const start0 = bitems[0] && bitems[0].resume_ms > 5000 ? bitems[0].resume_ms / 1000 : 0;
      if (at === 'now' && state.browserQueue.length) { state.browserQueue.splice(state.browserIndex + 1, 0, ...bitems); if (typeof markBrowserQueue === 'function') markBrowserQueue(); browserPlay(state.browserIndex + 1, start0, true); return true; }
      if (replace || at === 'now') browserLoad(bitems, o.shuffle); else if (at === 'next') { state.browserQueue.splice(state.browserIndex + 1, 0, ...bitems); if (typeof markBrowserQueue === 'function') markBrowserQueue(); if (typeof clearPreload === 'function') clearPreload(); } else browserAppend(bitems);
      // (as on a zone and for library songs: one song played next says so; one played now says nothing, it plays)
      if (!replace && at !== 'now' && !o.quiet) toast(bitems.length === 1 ? (at === 'next' ? 'Playing next' : 'Added to queue') : `${countOf(bitems.length, 'songs')} added`);
      return true;
    }
    const zoneItems = qitems.map((q) => {
      const rms = q && q.resume_ms > 5000 ? Math.round(q.resume_ms) : 0;
      if (rms) return { ...q, resume_ms: rms };
      const { resume_ms: _, ...rest } = q || {};
      return rest;
    });
    // (every change of the zone's queue takes its turn: an add can't be lost to a replace still waiting)
    if (at === 'now') { try { await zoneOp(zid, async (t) => { await api('POST', `/zones/${encodeURIComponent(zid)}/queue`, { items: zoneItems, at: 'next', replace: false, play: false }, { signal: t.signal }); const ev0 = evOf(zid); const st = await api('POST', `/zones/${encodeURIComponent(zid)}/transport`, { action: 'next' }, { repeat: true, signal: t.signal }); applyAnswer(st, ev0); }, o.turn); renderBar(); refreshQueue(); return true; } catch (e) { toast(e.message, 'error'); return false; } }
    if (replace && o.shuffle !== undefined) return loadZoneQueue(zoneItems, o.shuffle, o);
    const wait = replace ? startWait('play', zid, zoneItems[0].title || '', true, true) : null;
    try { await zoneOp(zid, (t) => { if (replace) startSending(wait, zid); return api('POST', `/zones/${encodeURIComponent(zid)}/queue`, { items: zoneItems, at, replace, play: replace }, { signal: t.signal }); }, o.turn); if (replace) startSent(wait); if (!replace && !o.quiet) toast(zoneItems.length === 1 ? (at === 'next' ? 'Playing next' : 'Added to queue') : `${countOf(zoneItems.length, 'songs')} added`); refreshQueue(); return true; } catch (e) { if (replace) startFail(e.message, false, wait); else toast(e.message, 'error'); return false; }
  };
