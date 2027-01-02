  // Save the email or website that music from Pubky needs (Home's Get started card and Settings › This node, one
  // way for both). An empty field says what to enter instead of doing nothing; the toast says what
  // the node answered (an older node's answer without `discovery`: on, as before).
  let settingsDraw = 0; // (Settings' newest read: an older, slower one doesn't draw over it)
  const saveContact = async (input) => {
    const c = input.value.trim();
    if (!c) { toast('Enter an email or website', 'error'); input.focus(); return; }
    try {
      const r = await api('PUT', '/node/settings', { contact: c });
      const on = !(r && r.discovery === false);
      homeCache.clear(); toast(on ? 'Contact saved; music from Pubky is on' : 'Contact saved, but music from Pubky didn’t start: Save tries again', on ? '' : 'error'); render();
    } catch (e) { toast(e.message, 'error'); }
  };
  // ---- first run (steward next-3, item 2) ------------------------------------
  // Home's "Get started" card: only the steps that matter on this node and to this person
  // (GET /v1/me/first-steps): add music, play something, the contact Discover needs, speakers and
  // Pubky sign-in. It goes once every step that isn't optional is done, or when hidden: by the
  // owner for everyone (kept on the node; Settings › Home for everyone shows it again), by a
  // listener in their browser.
  const setupHiddenHere = () => { try { return localStorage.getItem('pm.setupHidden') === '1'; } catch { return false; } };
  const setupPlayTarget = () => {
    const z = currentZone();
    if (z) return z.id === BROWSER ? { where: `It plays ${hereIn()}`, room: false } : { where: `It plays on ${z.name}`, room: true };
    if (state.zonesSeen && !isBrowser()) {
      if (state.zoneChoice && state.zoneChoice.gone) return { where: 'Pick a zone first', room: false, gone: true };
      return { where: `It plays on ${(state.zoneChoice && state.zoneChoice.name) || 'that zone'} once it is back`, room: true };
    }
    const kept = (!isBrowser() && state.zoneChoice && state.zoneChoice.name) || (!state.zonesSeen && !state.zonePicked && barKept().zone) || '';
    if (kept && !isHereLabel(kept)) return { where: `It plays on ${kept}`, room: true };
    return { where: `It plays ${hereIn()}`, room: false };
  };
  const setupPlaySub = (tracks, musicTodo) => {
    if (musicTodo) return 'Once your music is in.';
    const { where, room, gone } = setupPlayTarget();
    const pick = shellMode() === 'phone' ? 'pick one in Zones, or its name at the top of Now playing' : 'use the zone button at the bottom right';
    if (tracks) return `${where}${gone ? ': ' : `. ${room ? 'To play on another device' : 'To play on speakers or another device'}, `}${pick}.`;
    return `Search for a song, or browse your services in Settings › Music services. ${where}${gone ? ': ' : `, or to play on ${room ? 'another' : 'a'} speaker, `}${pick}.`;
  };
  updateSetupPlayWhere = () => {
    const box = $('#h-setup');
    if (!box || !box.setupPlayState) return;
    const sub = $('.setup-step[data-step="play"] .sub', box);
    if (!sub) return;
    wordsIn(sub, setupPlaySub(box.setupPlayState.tracks, box.setupPlayState.musicTodo));
  };
  const renderSetup = async () => {
    const box = $('#h-setup'); if (!box) return;
    const owner = isOwner();
    const [info, fs, user, bundled] = await Promise.all([
      api('GET', '/info'), api('GET', '/me/first-steps'), owner ? pubkyUser() : null,
      owner ? api('GET', '/homeserver/bundled').catch(() => null) : null,
    ]).catch(() => [null]);
    if (!info || !fs || state.view !== 'home' || !box.isConnected) return;
    state.info = info;
    // (the node didn't say in 15 s whether it holds a Pubky session: the Pubky step is left out
    // rather than offering a sign-in as if signed out)
    if (owner && state.pubkyUser === undefined) fs.steps = fs.steps.filter((x) => x.id !== 'pubky' || x.done);
    // Hidden in this browser before the node kept it: the owner's choice moves to the node
    if (owner && setupHiddenHere() && !fs.hidden) { try { localStorage.removeItem('pm.setupHidden'); } catch { /* no storage */ } api('PUT', '/node/settings', { first_steps_hidden: true }).catch(() => {}); fs.show = false; }
    state.setupShown = fs.show && (owner || !setupHiddenHere());
    if (!state.setupShown) { box.innerHTML = ''; return; }
    // (only the card's Play from line needs them, not drawn while a scan runs: the card drawn again
    // every 1.5 s then doesn't ask; a failed read leaves them unread, so Search asks again)
    if (!state.sources && !info.scanning) { try { await loadSources(); } catch { /* still unread */ } }
    if (state.view !== 'home' || !box.isConnected) return;
    // A service someone signed in to, or a server of their own (the node's own rule: streams_from_an_account)
    const svcSigned = (state.sources || []).some((x) => !['archive', 'audius', 'jamendo', 'podcasts', 'radio', 'library'].includes(x.id) && srcHealthy(x) && !/^(previews|browser)/.test(String(x.status || '')));
    // A folder added from the card makes its step needless; it stays, ticked, until the page reloads
    // (ticked too once a service is signed in to, here or in another tab, and once the folder was read, songs or
    // none: left open, it hid every later step; never before a new password for apps, which comes first)
    if (fs.steps.some((x) => x.id === 'music')) state.setupMusic = true;
    else if (state.setupMusic && owner) fs.steps.splice(fs.steps.filter((x) => /^token/.test(x.id)).length, 0, { id: 'music', done: !info.scanning || info.library.tracks > 0 || svcSigned, optional: false });
    const hsHere = !!(bundled && bundled.configured && bundled.reachable);
    const tracks = info.library.tracks > 0;
    const has = Object.fromEntries(fs.steps.map((x) => [x.id, x.done]));
    const musicTodo = fs.steps.some((x) => x.id === 'music' && !x.done);
    let suggestions = [];
    if (musicTodo && !info.scanning) suggestions = await api('GET', '/library/folders/suggest').catch(() => []);
    if (state.view !== 'home' || !box.isConnected) return;
    const n = (x) => Number(x).toLocaleString();
    const reading = info.scanning ? `Reading your files… ${countOf(n(info.library.tracks), 'songs')} so far.` : '';
    const musicBody = info.scanning
      ? '<p class="small" role="status"></p>'
      : `${suggestions.length ? `<div class="setup-suggest">${suggestions.map((f) => `<button class="btn sm" data-addfolder="${esc(f.path)}">${icon('plus')} ${esc(f.path)} <span class="muted">${f.more ? 'over ' : ''}${n(f.audio_files)} audio files</span></button>`).join('')}</div>` : ''}
        <div class="toolbar"><input class="input" id="setupfolder" placeholder="${suggestions.length ? 'Or another folder' : 'The folder with your music, e.g. /home/you/Music'}" aria-label="Music folder on this computer"><button class="btn primary" id="setupadd">Add folder</button></div>
        <p class="muted small">No music files on this computer? <a class="lnk" href="/sources" data-setup-sources>Play from ${(state.sources || []).some((x) => x.id === 'jamendo' && x.status === 'ready') ? 'Internet Archive, Audius or Jamendo' : 'Internet Archive or Audius'}</a> (no account needed).</p>`;
    const playSub = esc(setupPlaySub(tracks, musicTodo));
    const text = {
      token_config: () => ['Change the password for apps', 'The password for apps (the API token) was in a saved queue’s links, where everyone who could use that zone could read it. It is set in the node’s config (<code>[api] token</code> in node.toml, <code>PM_TOKEN</code> in Docker): change it there and restart the node. Every app then needs the new one.', `<a class="btn sm primary" href="${TOKEN_GUIDE}" target="_blank" rel="noopener">${icon('external')} How to change it</a>`],
      token: () => ['Make a new password for apps', 'The password for apps (the API token) was in a saved queue’s links, where everyone who could use that zone could read it. Make a new password in Settings › This node: every app then needs the new one, and your other browsers log in again.', '<a class="btn sm primary" href="/settings/node" data-setup-settings>Open This node</a>'],
      music: () => ['Connect your music', has.music ? `${countOf(n(info.library.tracks), 'songs')}${info.library.albums ? ` · ${countOf(n(info.library.albums), 'albums')}` : ''}. More folders: Library › Node library.` : 'Sign in to a streaming service or add a music folder from this node.', musicBody],
      play: () => ['Play something', playSub, tracks ? `<button class="btn sm primary" id="setupplay">${icon('play')} Shuffle my music</button>` : musicTodo ? '' : '<button class="btn sm" data-setup-sources>Music services</button>'],
      contact: () => ['See what people on Pubky play', has.contact ? 'Trending songs, tags and friends\' picks show on Discover.' : 'The music index (Pinakes), MusicBrainz and Wikipedia ask each app for a way to reach whoever runs it: an email or a website. It goes only to them.', '<div class="toolbar"><input class="input" id="setupcontact" placeholder="you@example.org or https://your.site" aria-label="Your email or website"><button class="btn" id="setupcontactsave">Save</button></div>'],
      speakers: () => ['Play on your speakers (optional)', 'No speaker found yet. Speakers and streamers on your network show up by themselves; Snapcast and MPD need a line in the node’s config.', `<div class="toolbar"><button class="btn sm" id="setupspeakers">Look for speakers</button><a class="lnk small" href="${SPEAKERS_GUIDE}" target="_blank" rel="noopener">Which speakers work</a></div>`],
      pubky: () => (hsHere && !has.pubky
        ? ['Create your Pubky account here (optional)', 'This node has its own Pubky homeserver. Create your account on it with the Pubky Ring app: your collections, bookmarks, tags and files stay on this machine. Or sign in to a homeserver you already use.', '<div class="toolbar"><button class="btn sm primary" id="setupcreate">Create account here</button><button class="btn sm" id="setupsignin">Use an existing homeserver</button></div>']
        : ['Keep your collections on Pubky (optional)', has.pubky || user ? 'Signed in: collections, bookmarks and tags are kept on your homeserver.' : 'Sign in with the Pubky Ring app: your collections, bookmarks and tags are kept in your own Pubky storage and follow you to another node.', '<button class="btn sm" id="setupsignin">Sign in</button>']),
    };
    const urgentToken = fs.steps[0] && (fs.steps[0].id === 'token' || fs.steps[0].id === 'token_config');
    // (the node says whether music is still missing: what the services' states say only ticks a step it left out)
    const noMusicYet = owner && !urgentToken && !tracks && (musicTodo || (fs.steps[0] && fs.steps[0].id === 'music' && !fs.steps[0].done));
    const step = (x, no) => { const [title, sub, body] = text[x.id](); return `<li class="setup-step ${x.done ? 'done' : ''}" data-step="${x.id}"><span class="stepmark" aria-hidden="true">${x.done ? icon('check') : no}</span><div class="grow"><div class="name">${title}${x.done ? '<span class="sr-only"> (done)</span>' : ''}</div><div class="sub">${sub}</div>${x.done ? '' : body}</div></li>`; };
    const done = fs.steps.filter((x) => x.done).length;
    // Only the next step, one at a time. The card goes with the last step that isn't optional, so that
    // one brings the optional ones left (speakers, Pubky) along: they would never show otherwise
    const open = fs.steps.filter((x) => !x.done && text[x.id]); const needed = open.filter((x) => !x.optional);
    const nextSteps = needed.length > 1 ? needed.slice(0, 1) : open;
    let html = '';
    if (noMusicYet) {
      html = `<section class="section fadein" aria-labelledby="setuph"><div class="card setup-card connect-music-card"><div class="section-head"><h3 id="setuph">Connect your music</h3><button class="link" id="setuphide">Hide</button></div><p class="muted small">Sign in to a streaming service or add a folder from this node.</p><div class="connect-music-btns"><button class="btn primary" type="button" data-connect-svc="tidal">TIDAL</button><button class="btn" type="button" data-connect-svc="qobuz">Qobuz</button></div><div class="setup-step" data-step="music"><div class="grow"><div class="name">Add a folder</div><div class="sub">${info.scanning ? '' : 'Or index music files kept on this node.'}</div>${musicBody}</div></div>${musicTodo ? '<p class="muted small">Moving from another node? <a class="lnk" href="/settings/backup" id="setuprestore">Restore it from a backup</a> instead.</p>' : ''}</div></section>`;
    } else if (nextSteps.length) {
      html = `<section class="section fadein" aria-labelledby="setuph"><div class="card setup-card"><div class="section-head"><h3 id="setuph">Get started</h3><span class="muted small">${done} of ${fs.steps.length} done</span><button class="link" id="setuphide">Hide these steps</button></div>${info.scanning && !nextSteps.some((x) => x.id === 'music') ? '<p class="small" role="status"></p>' : ''}<ol class="setup-steps">`
        + nextSteps.map((x) => step(x, fs.steps.indexOf(x) + 1)).join('')
        + '</ol></div></section>';
    } else {
      box.innerHTML = '';
      box.setupPlayState = null;
      return;
    }
    const again = () => { clearTimeout(state.setupTimer); state.setupTimer = setTimeout(() => { if (state.view === 'home') renderSetup(); }, 1500); };
    // While the files are read only the count changes: the card stays, with the focus and what is typed in it
    const count = () => { const c = $('[role="status"]', box); if (c) wordsIn(c, reading); };
    const drawn = html.replace(playSub, ''); // (where it plays is kept up by updateSetupPlayWhere)
    if (info.scanning && box.firstElementChild && box.setupHtml === drawn) { count(); state.setupScanning = true; again(); return; }
    box.innerHTML = html; box.setupHtml = drawn; box.setupPlayState = !noMusicYet && nextSteps.some((x) => x.id === 'play') ? { tracks, musicTodo } : null; count();
    { const nc = $('#h-needcontact'); if (nc && nextSteps.some((x) => x.id === 'contact')) nc.hidden = true; } // (Home's own line asks for it too: once is enough)
    const addFolder = async (path) => {
      if (!path) return;
      try { const r = await api('POST', '/library/folders', { path }); toast(r.scan_started ? 'Folder added: reading your files' : 'Folder added'); watchScan({ scanning: true }); renderSetup(); } catch (e) { toast(e.message, 'error'); }
    };
    $$('[data-connect-svc]', box).forEach((b) => b.onclick = () => setView('settings', { tab: 'services', source: b.dataset.connectSvc }));
    $$('[data-addfolder]', box).forEach((b) => b.onclick = () => addFolder(b.dataset.addfolder));
    const fi = $('#setupfolder'); if (fi) { $('#setupadd').onclick = () => addFolder(fi.value.trim()); fi.onkeydown = (e) => { if (e.key === 'Enter') $('#setupadd').click(); }; }
    $$('[data-setup-sources]', box).forEach((so) => so.onclick = (e) => { e.preventDefault(); setView('settings', { tab: 'services' }); });
    $$('[data-setup-settings]', box).forEach((el) => el.onclick = (e) => { e.preventDefault(); setView('settings', 'node'); });
    // While the files are read the card counts them; when done, Home shows the albums once
    if (info.scanning) { state.setupScanning = true; again(); } else if (state.setupScanning) { state.setupScanning = false; render(); }
    const pb = $('#setupplay'); if (pb) pb.onclick = async () => {
      try { await shuffleMyMusic(); again(); } catch (e) { toast(e.message, 'error'); }
    };
    const ci = $('#setupcontact'); if (ci) {
      const save = () => saveContact(ci);
      $('#setupcontactsave').onclick = save; ci.onkeydown = (e) => { if (e.key === 'Enter') $('#setupcontactsave').click(); };
    }
    const sp = $('#setupspeakers'); if (sp) sp.onclick = () => setView('settings', 'playback');
    const sr = $('#setuprestore'); if (sr) sr.onclick = (e) => { e.preventDefault(); settingsAt('backup', 'restore'); };
    const si = $('#setupsignin'); if (si) si.onclick = () => settingsAt('accounts', 'resign');
    const sc = $('#setupcreate'); if (sc) sc.onclick = () => settingsAt('accounts', 'create');
    $('#setuphide').onclick = async () => {
      if (owner) {
        try { await api('PUT', '/node/settings', { first_steps_hidden: true }); toast('Hidden for everyone on this node. Settings › This node shows them again.'); } catch (e) { toast(e.message, 'error'); return; }
      } else { try { localStorage.setItem('pm.setupHidden', '1'); } catch { /* still hidden for now */ } }
      state.setupShown = false; box.innerHTML = '';
      // Its contact step said why Pubky's rows are missing: now Home's line does
      const nc = $('#h-needcontact'); if (nc) nc.hidden = false;
    };
  };

  // ---- Navigation answers at once (owner, 2026-11-04) ----
  // setView() starts a navigation: the place clicked is marked at once (markTabs), a thin bar runs along
  // the top until the page is drawn, and a page that has drawn nothing of its own after 120 ms shows a
  // skeleton ("Still loading…" after 2 s). A newer navigation supersedes it: the reads the page's code
  // (renderPage's `api`, below) started before the page showed its content are aborted and never
  // answer, so the old page stops where it was and draws nothing (A→B ends on B). Reads started once it
  // shows its content (handlers, polls, slower extras) are never aborted and settle as usual. Changes
  // (anything but GET) are never held back.
  let navGen = 0; let navCtl = new AbortController(); let navStop = () => {}; let navRendering = Promise.resolve();
  const NEVER = () => new Promise(() => {}); // a fresh one each time: nothing piles up on a shared one
  const navApiFor = (gen, ctl, drawing) => (method, path, body, opts = {}) => {
    // Changes, and reads a press makes (a handler's GET before its PUT), are never held back
    if (method !== 'GET' || inHandler) return api(method, path, body, opts);
    // Once the page shows its content (or its code is done), its reads are as before: handlers, polls and
    // slower extras are never held back
    if (!drawing.on || opts.signal === null) return api(method, path, body, opts);
    if (gen !== navGen) return NEVER();
    return api(method, path, body, { ...opts, signal: opts.signal || ctl.signal, navRead: !!drawing.nav })
      .then((r) => (gen === navGen ? r : NEVER()), (e) => (gen === navGen ? Promise.reject(e) : NEVER()));
  };
  const NAV_SKELETON = `<div class="navskel" aria-busy="true"><div class="skeleton" style="height:28px;width:220px"></div><div class="skeleton sk-row" style="height:16px;width:140px;margin:10px 0 22px"></div>${skelRows(6)}${SLOW}</div>`;
  // Drawn: something of the page's own that isn't a placeholder (a page's own loading() is one)
  const pageDrawn = (before) => { const f = main.firstElementChild; return f !== before && !main.querySelector(':scope > .navskel, :scope > .skeleton, :scope > .sk-grid'); };
  // Another page opened (not the first one, not a new query): where the focus goes. When it was on
  // what the new page replaced (a tile, a row's link, the page's Back), it had fallen to the page's
  // body, so the next Tab started at the sidebar and a screen reader said nothing of the new page: it
  // goes to the page's heading (else the page). Anywhere else (a sidebar place, the search box, the
  // player) it stays, and the page's name is said instead. A page that puts the focus somewhere itself
  // keeps that.
  let personActed = false;
  for (const type of ['keydown', 'pointerdown']) document.addEventListener(type, () => { personActed = true; }, { capture: true, once: true });
  const lostFocus = () => { const a = document.activeElement; return !a || a === document.body; };
  // (one that is drawn: a phone's Settings has the other panels' titles in the page, hidden)
  const shown = (el) => el.getClientRects().length > 0;
  const pageHeading = () => [...main.querySelectorAll(':scope h1, :scope .page-head h2')].find(shown) || [...main.querySelectorAll(':scope h2')].find(shown) || null;
  // (its words without the count beside them: "Artists", not "Artists2")
  const headingName = (h) => (h ? [...h.childNodes].filter((n) => n.nodeType === 3 || (n.nodeType === 1 && !n.matches('.count, [aria-hidden="true"]'))).map((n) => n.textContent).join('').trim() : '');
  // (`h`: another heading, for a page whose own isn't one pageHeading finds: Search's empty page)
  const focusPage = (h = pageHeading()) => {
    if (!h) { main.focus({ preventScroll: true }); return document.activeElement === main ? main : null; }
    // (only for this: a click on the heading later doesn't take the focus; no ring on a heading that
    // can't be pressed)
    if (!h.hasAttribute('tabindex')) { h.setAttribute('tabindex', '-1'); h.dataset.navfocus = ''; h.addEventListener('blur', () => { if (h.dataset.navfocus != null) { h.removeAttribute('tabindex'); delete h.dataset.navfocus; } }, { once: true }); }
    h.focus({ preventScroll: true });
    if (document.activeElement === h) return h;
    main.focus({ preventScroll: true }); return document.activeElement === main ? main : null;
  };
  // Try again on a page that could not be read (failedHtml) draws the page again, so the focus on it
  // fell to the body (Enter did nothing more, and a screen reader said nothing of what came back): it
  // goes to the new Try again when the read failed again, else to the page's heading. (only when the
  // focus was in the page and nothing else took it meanwhile; not after another page opened, or after
  // a click or key of theirs meanwhile)
  // (`self`: the control the press was on, element or selector — pressing it again meanwhile is not
  // something else; a `dialog` / `.menu` match treats everything inside it as part of the press)
  const watchAct = (on = true, self = null) => {
    let acted = false;
    const ctl = on ? new AbortController() : null;
    if (ctl) {
      const same = (ev) => ev.type === 'pointerdown' || ev.key === 'Enter' || ev.key === ' ';
      const hit = (ev) => (typeof self === 'function' ? self(ev) : typeof self === 'string' ? (ev.target.closest ? ev.target.closest(self) : null) : self && self.contains(ev.target) ? self : null);
      const again = (ev) => { const h = hit(ev); return !!h && ((h.matches && h.matches('dialog, .menu')) || same(ev)); };
      const mark = (ev) => { if (!ev.repeat && !again(ev)) { acted = true; ctl.abort(); } };
      for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, mark, { capture: true, passive: true, signal: ctl.signal });
      navCtl.signal.addEventListener('abort', () => ctl.abort(), { once: true, signal: ctl.signal });
    }
    return { acted: () => acted, stop: () => ctl && ctl.abort() };
  };
  // (`pick`: a better place than the heading, when the page could be read)
  const retryPage = (draw, pick = null, box = null) => {
    const cur = document.activeElement;
    const had = main.contains(cur); const gen = navGen;
    const self = box || (had ? cur.closest('[data-failed], #irelretry, #albumsfavretry') || cur : null);
    const act = watchAct(had, self);
    const out = draw();
    const place = () => {
      act.stop();
      if (!had || act.acted() || gen !== navGen || !lostFocus()) return;
      const b = [...main.querySelectorAll('[data-failed] [data-retry]')].find(shown);
      const to = b || (pick && pick());
      if (!to) focusPage(); else if (/^H\d$/.test(to.tagName)) focusPage(to); else to.focus({ preventScroll: true });
    };
    Promise.resolve(out).then(place, place);
    return out;
  };
  // The same for Try again in one box of a page (a service's sign-in box, Settings' ListenBrainz), which
  // draws only that box again: the focus goes to the box's new Try again (`again`) when the read failed
  // again, else to the box (no ring, it is not a control); only when the focus was in the box and
  // nothing was clicked or typed meanwhile, and no other page opened (Back/Forward with no click or key)
  // holdFocus(box) notes, at the press, whether the focus is in the box; the place() it returns, called
  // once the box is drawn again, puts it there (on `again`, else on the box) under the same rules. A
  // press whose own request comes first (ListenBrainz's Connect, Disconnect) notes it before that
  // request, as a button disabled meanwhile has lost the focus by the time the box is drawn. A box with an
  // id that the page drew again in place meanwhile (Settings while its first Pubky sync runs) is the new
  // one of that id.
  const holdFocus = (box0) => {
    const had = box0.contains(document.activeElement); const gen = navGen;
    let done = false; const act = watchAct(had);
    return (again, nextBox = null) => {
      if (done) return; done = true;
      act.stop();
      const b0 = nextBox || box0;
      const box = b0.isConnected ? b0 : b0.id ? document.getElementById(b0.id) : null;
      if (!had || act.acted() || gen !== navGen || !box || !lostFocus()) return;
      const b = again && box.querySelector(again);
      if (b) { b.focus({ preventScroll: true }); return; }
      const mark = !box.hasAttribute('tabindex'); const unmark = () => { box.removeAttribute('tabindex'); delete box.dataset.navfocus; };
      if (mark) { box.setAttribute('tabindex', '-1'); box.dataset.navfocus = ''; box.addEventListener('blur', unmark, { once: true }); }
      box.focus({ preventScroll: true });
      if (mark && document.activeElement !== box) { box.removeEventListener('blur', unmark); unmark(); } // (hidden meanwhile: it took no focus)
    };
  };
  const retryBox = (box, draw, again) => {
    const hold = holdFocus(box); const place = () => hold(again);
    const out = draw();
    Promise.resolve(out).then(place, place);
    return out;
  };
  const navigate = (fresh, moveFocus = false) => {
    const gen = ++navGen; navCtl.abort(); navCtl = new AbortController();
    navStop(); const superseded = new Promise((res) => { navStop = res; });
    let bar = document.getElementById('navprog');
    if (!bar) { bar = document.createElement('div'); bar.id = 'navprog'; bar.className = 'navprog'; bar.setAttribute('aria-hidden', 'true'); document.body.appendChild(bar); }
    // One status region outside the page, there before its words change, so "Loading…" is announced
    let said = document.getElementById('navstatus');
    if (!said) { said = document.createElement('p'); said.id = 'navstatus'; said.className = 'sr-only'; said.setAttribute('role', 'status'); document.body.appendChild(said); }
    bar.hidden = false;
    const before = main.firstElementChild;
    const skel = fresh ? setTimeout(() => {
      if (gen !== navGen || main.firstElementChild !== before) return;
      main.innerHTML = NAV_SKELETON; said.textContent = 'Loading…'; slowNote(main, () => gen === navGen && !!main.querySelector(':scope > .navskel'));
    }, 120) : 0;
    // Settles when the page has drawn its content (not when its slower extras arrive), when its code is
    // done, when a newer navigation takes over, or after 15 s at the most: the control that started it
    // (a sidebar place) and the bar never stay busy for good
    let mo = null; let cap = 0; let capped = false; let drawing = null;
    // A fresh page comes in with a short rise (and its first tiles and rows after one another); the
    // class goes after that, so what arrives later on the page doesn't move
    const pageIn = () => { if (!fresh) return; clearTimeout(main.viewInT); main.classList.remove('view-in'); void main.offsetWidth; main.classList.add('view-in'); main.viewInT = setTimeout(() => main.classList.remove('view-in'), 900); };
    // (moved: the page's heading had the focus; it is put there again when the page's code is done if
    // a later draw of the page took it away)
    let moved = false;
    const place = () => { if (!moveFocus || gen !== navGen) return; if (lostFocus()) moved = !!focusPage(); };
    const had = document.activeElement;
    const drawn = new Promise((res) => { mo = new MutationObserver(() => { if (gen === navGen && pageDrawn(before)) { if (drawing) drawing.on = false; pageIn(); place(); res(); } }); /* a newer page's first draw isn't this one's */ mo.observe(main, { childList: true }); cap = setTimeout(() => { capped = true; res(); }, 15000); });
    const end = () => {
      clearTimeout(skel); clearTimeout(cap); mo.disconnect();
      if (gen !== navGen) return;
      bar.hidden = true; said.textContent = '';
      // (the focus stayed where it was: the page's name is said)
      // (a moment later, and only if the focus is still where it was: a page that put it in a field
      // of its own says enough)
      if (moveFocus && !moved && !capped) setTimeout(() => { if (gen !== navGen || document.activeElement !== had) return; const name = headingName(pageHeading()); if (name) said.textContent = name; }, 60);
    };
    const t0 = performance.now(); const shown = state.view;
    fromNav = true; let rendering; try { rendering = render(); } finally { fromNav = false; } navRendering = rendering; drawing = lastDrawing;
    if (moveFocus) drawing.done.then(() => { if (moved && gen === navGen && lostFocus()) focusPage(); });
    // Usage insights: how this page went (drawn, or its code failed or it never drew in 15 s); a
    // newer page first says nothing
    if (window.PM_USAGE) Promise.race([rendering.then(() => 'ok', () => 'failed'), superseded.then(() => null), drawn.then(() => (capped ? 'failed' : 'ok'))]).then((o) => { if (o) PM_USAGE.loaded(shown, o, performance.now() - t0); });
    return Promise.race([rendering, superseded, drawn]).finally(end);
  };

  // ---- render --------------------------------------------------------------
  // The page's code reads through its own `api`, tied to the navigation that draws it (navigate above)
  // (fromNav: this draw is a page being opened, not a redraw after a socket event or a timer;
  // usage insights count only the reads of a page opened or redrawn by a press)
  let lastDrawing = null; let fromNav = false;
  const render = () => {
    const drawing = { on: true, nav: fromNav || inHandler > 0 || pressing > 0 }; lastDrawing = drawing; // (or a press redraws it)
    // A page opened by a press is the page's own reading, not the press's
    const outer = inHandler; inHandler = 0; let p;
    try { p = renderPage(navApiFor(navGen, navCtl, drawing)); } finally { inHandler = outer; }
    // (a page drawn: the room at its foot for an open YouTube panel counts its own scroll padding)
    const drawn = () => { drawing.on = false; markDownloads(); dropStaleSelect(); if (drawing === lastDrawing) { pageTitle(); placeConnbar(); } }; drawing.done = p.then(drawn, drawn);
    return p;
  };
  // Shared Music services helpers used inside Settings › Music services (owner, listener, phoneMode)
  const fillServiceDetails = async (bodyEl, cur, api) => {
    if (!bodyEl || !bodyEl.isConnected || !cur) return;
    // (a service closed, opened again or drawn again: an older read, however late, draws nothing)
    const mine = bodyEl.fillNo = (bodyEl.fillNo || 0) + 1; const live = () => bodyEl.isConnected && bodyEl.fillNo === mine;
    const phone = phoneMode();
    const help = (h) => (h ? `<p class="set-help">${h}</p>` : '');
    const row = (label, h, ctl, cls = '') => `<div class="set-row ${cls}"><div class="set-label"><div class="set-name">${label}</div>${help(h)}</div>${ctl ? `<div class="set-ctl">${ctl}</div>` : ''}</div>`;
    const block = (label, h, body) => `<div class="set-row set-block">${label || h ? `<div class="set-label">${label ? `<div class="set-name">${label}</div>` : ''}${help(h)}</div>` : ''}<div class="set-body">${body}</div></div>`;
    const group = (title, body) => `<div class="set-group">${title ? `<h3 class="set-h">${title}</h3>` : ''}<div class="set-rows">${body}</div></div>`;
    const subGroup = (title, body) => `<div class="set-group"><h4 class="set-h">${title}</h4><div class="set-rows">${body}</div></div>`;
    const srcThumb = (title, img) => `<span class="thumbwrap">${rowMono(title)}${img ? `<img class="thumb" src="${esc(imgSrc(img))}" alt="" loading="lazy" data-err="remove">` : ''}</span>`;
    const srcSwitch = (x, where) => `<input type="checkbox" class="switch" role="switch" data-src-on="${esc(x.id)}" ${x.enabled ? 'checked' : ''} aria-label="${esc(x.name)}${where}">`;
    const active = cur.id;
    let tidal = null; let tidalSi = null; let tidalNo; if (active === 'tidal') { tidalNo = signinAsk('tidal'); try { tidalSi = await api('GET', '/sources/tidal/signin'); tidal = tidalSi.details.status || null; } catch { tidalSi = null; tidal = null; } if (!live()) return; }
    const serverAddrHint = '<p class="muted small">Remote servers must start with <strong>https://</strong> so your address and sign-in stay encrypted. Plain <strong>http://</strong> is allowed only for local addresses on your network.</p>';
    const untrustedBanner = (prefix, label, url, untrusted) => untrusted
      ? `<div class="notice warn"><p><strong>Confirm this network before connecting to ${esc(label)}.</strong> This saved server (${esc(url || '')}) uses plain <strong>http://</strong>, so passwords and streams travel unencrypted on the local network.</p><button class="btn sm primary lineact" id="${prefix}trustnet" data-trust-net="${prefix === 'sub' ? 'subsonic' : prefix === 'jf' ? 'jellyfin' : 'plex'}" type="button">Yes, trust this network</button></div>`
      : '';
    let sub = null; let subPls = []; if (active === 'subsonic') { try { sub = await api('GET', '/sources/subsonic/server'); if (sub.connected && !(sub.network_untrusted || cur.network_untrusted)) subPls = await api('GET', '/sources/subsonic/playlists').catch(() => []); } catch { sub = null; } if (!live()) return; }
    const subUntrusted = !!(active === 'subsonic' && sub && sub.connected && (sub.network_untrusted || cur.network_untrusted));
    const subAccount = active !== 'subsonic' ? '' : sub && sub.connected
      ? row(`Signed in as ${esc(sub.user || '')}`, `${esc(sub.name || 'Your server')}${sub.version ? ' ' + esc(sub.version) : ''} · ${esc(sub.url || '')} · its music in search, its playlists below`, '<button class="btn ghost sm" id="subforget">Forget this server</button>', 'sg-in')
        + (subUntrusted ? '' : `<section class="section"><div class="section-head"><h3>Its playlists</h3><span class="muted small">import one as a private Pubky collection (songs need a MusicBrainz id or ISRC on the server)</span></div>${subPls.length ? `<div class="list">${subPls.map((p) => `<div class="list-row"><div class="grow"><div class="name" title="${esc(p.name)}">${esc(p.name)}</div><div class="sub">${p.songs} song${p.songs === 1 ? '' : 's'}</div></div><button class="btn sm" data-subpl="${esc(p.id)}" aria-label="Import ${esc(p.name)}">${icon('download')} Import</button></div>`).join('')}</div>` : '<p class="muted small">No playlists on the server.</p>'}</section>`)
      : `<form class="card subform" id="subform"><p class="sg-lead" data-sg="lead">Play your own music server here: Navidrome, Airsonic, Gonic, Ampache, LMS or another Odeion server. Needs its address, a user and password.</p>${serverAddrHint}<label class="field"><span>Server address</span><input class="input" name="url" placeholder="https://music.example.com" autocomplete="url" required></label><label class="field"><span>User</span><input class="input" name="user" autocomplete="username" required></label><label class="field"><span>Password</span><input class="input" name="password" type="password" autocomplete="current-password" required></label><div class="toolbar"><button class="btn primary" id="subconnect" type="submit">${icon('zone')} Connect</button></div></form>`;
    let jf = null; let jfPls = []; if (active === 'jellyfin') { try { jf = await api('GET', '/sources/jellyfin/server'); if (jf.connected && !(jf.network_untrusted || cur.network_untrusted)) jfPls = await api('GET', '/sources/jellyfin/playlists').catch(() => []); } catch { jf = null; } if (!live()) return; }
    const jfUntrusted = !!(active === 'jellyfin' && jf && jf.connected && (jf.network_untrusted || cur.network_untrusted));
    const jfAccount = active !== 'jellyfin' ? '' : jf && jf.connected
      ? row(`Signed in as ${esc(jf.user || '')}`, `${esc(jf.server_name || 'Jellyfin')}${jf.version ? ' ' + esc(jf.version) : ''} · ${esc(jf.url || '')} · its music in search, its playlists below`, '<button class="btn ghost sm" id="jfout">Sign out</button>', 'sg-in')
        + (jfUntrusted ? '' : `<section class="section"><div class="section-head"><h3>Its playlists</h3><span class="muted small">import one as a private Pubky collection (songs need a MusicBrainz recording id in Jellyfin)</span></div>${jfPls.length ? `<div class="list">${jfPls.map((p) => `<div class="list-row"><div class="grow"><div class="name" title="${esc(p.name)}">${esc(p.name)}</div><div class="sub">${p.songs} song${p.songs === 1 ? '' : 's'}</div></div><button class="btn sm" data-jfpl="${esc(p.id)}" aria-label="Import ${esc(p.name)}">${icon('download')} Import</button></div>`).join('')}</div>` : '<p class="muted small">No music playlists.</p>'}</section>`)
      : `<form class="card subform" id="jfform"><p class="sg-lead" data-sg="lead">Play your Jellyfin or Emby music here and import its playlists. Needs its address, a user and password (used once; only Jellyfin’s token is kept).</p>${serverAddrHint}<label class="field"><span>Server address</span><input class="input" name="url" placeholder="https://jellyfin.example.com" autocomplete="url" required></label><label class="field"><span>User</span><input class="input" name="user" autocomplete="username" required></label><label class="field"><span>Password</span><input class="input" name="password" type="password" autocomplete="current-password"></label><div class="toolbar"><button class="btn primary" id="jfin" type="submit">${icon('zone')} Sign in</button></div></form>`;
    let plex = null; if (active === 'plex') { try { plex = await api('GET', '/sources/plex/server'); } catch { plex = null; } if (!live()) return; }
    const plexUntrusted = !!(active === 'plex' && plex && plex.connected && (plex.network_untrusted || cur.network_untrusted));
    const plexAccount = active !== 'plex' ? '' : plex && plex.connected
      ? row(`Connected to ${esc(plex.server_name || 'Plex')}`, `${esc(plex.user ? plex.user + ' · ' : '')}${esc(plex.url || '')}${plex.version ? ' · ' + esc(plex.version) : ''}`, '<button class="btn ghost sm" id="plexout">Forget this server</button>', 'sg-in')
      : `<div class="card subform"><p class="sg-lead" data-sg="lead">Play your Plex Media Server’s music. Sign in with Plex to pick your server, or connect directly with your server’s address and Plex token.</p><div class="toolbar"><button class="btn primary" id="plexpin" type="button">${icon('external')} Sign in with Plex</button></div><div id="plexpinstatus"></div></div><form class="card subform" id="plexform"><p class="muted small">Or connect directly by address and token:</p>${serverAddrHint}<label class="field"><span>Server address</span><input class="input" name="url" placeholder="https://plex.example.com:32400" autocomplete="url" required></label><label class="field"><span>Plex token</span><input class="input" name="token" type="password" autocomplete="off" spellcheck="false" required></label><div class="toolbar"><button class="btn" id="plexconnect" type="submit">${icon('zone')} Connect</button></div></form>`;
    const netWarn = subUntrusted ? untrustedBanner('sub', sub.name || 'Your server', sub.url, true)
      : jfUntrusted ? untrustedBanner('jf', jf.server_name || 'Jellyfin', jf.url, true)
      : plexUntrusted ? untrustedBanner('plex', plex.server_name || 'Plex', plex.url, true) : '';
    let jam = null; if (!phone && active === 'jamendo') { try { jam = await api('GET', '/sources/jamendo/status'); } catch { jam = null; } if (!live()) return; }
    const jamAccount = phone || active !== 'jamendo' || !jam || !jam.configured || (!jam.signed_in && !jam.can_sign_in) ? ''
      : jam.signed_in ? row(`Signed in${jam.name ? ' as ' + esc(jam.name) : ''}`, 'Your Jamendo likes can come to Bookmarks here.', `<button class="btn sm" id="jamimport">${icon('bookmark')} Add my likes to Bookmarks</button><button class="btn ghost sm" id="jamout">Sign out</button>`, 'sg-in')
      : `<p class="sg-lead" data-sg="lead">Optional: brings your Jamendo likes to Bookmarks here. Search and full tracks need no account.</p><div class="toolbar"><button class="btn" id="jamin">${icon('zone')} Sign in to Jamendo</button></div>`;
    let spot = null; if (!phone && active === 'spotify') { try { spot = await api('GET', '/sources/spotify/status'); } catch { spot = null; } if (!live()) return; }
    const account = active === 'jamendo' ? jamAccount : active === 'subsonic' ? subAccount : active === 'jellyfin' ? jfAccount : active === 'plex' ? plexAccount : '';
    const stInfo = cur.id === 'tidal' || cur.id === 'qobuz' ? null : srcState({ ...cur, enabled: true });
    const phoneYtWarn = phone && cur.id === 'youtube';
    const onHelp = phoneYtWarn
      ? (cur.enabled ? 'Shown in scoped search and playable on this phone. Unofficial: against YouTube\u2019s terms, can stop working at any time, and uses no Google account or cookies.' : 'Hidden from search, Home and song pages. Switching on uses unofficial yt-dlp in place of YouTube\u2019s own player, against YouTube\u2019s terms, with no Google account or cookies.')
      : (cur.enabled ? 'Shown in search, on Home, on song and album pages and in the play order.' : 'Hidden from search, Home, song and album pages and the play order. Its sign-in and settings are kept.');
    const statusAndSwitch = group('',
      row(cur.enabled ? 'On' : 'Turned off', onHelp, srcSwitch(cur, ' on'))
      + (stInfo ? row('Status', esc(stInfo.long), `<span class="pill ${stInfo.cls === 'ok' ? 'ok' : stInfo.cls === 'bad' ? 'bad' : stInfo.cls === 'warn' ? 'warn' : ''}">${esc(stInfo.label)}</span>`) : '')
      + (cur.features ? row('What it does', (cur.features.length ? cur.features.map((f) => (phone && f === 'play' ? 'Plays on this phone' : phone && f === 'downloads' ? 'Downloads to this phone' : FEATURE_WORDS[f]) || esc(f)).join(' · ') : 'Nothing yet') + (cur.stage === 'unofficial' ? '. Unofficial: it can stop working at any time.' : cur.stage === 'beta' ? '. New here; tell us what breaks.' : '.'), cur.stage && cur.stage !== 'stable' ? `<span class="pill ${cur.stage === 'unofficial' ? 'warn' : ''}">${esc(cur.stage === 'unofficial' ? 'Unofficial' : 'Beta')}</span>` : '') : ''));
    if (state.signinFailed && state.signinFailed.svc === cur.id && /^signed in\b/.test(String(cur.status || ''))) state.signinFailed = null;
    const failed = state.signinFailed && state.signinFailed.svc === cur.id ? `<p class="notice warn src-failed">Last sign-in failed: ${esc(state.signinFailed.why)}</p>` : '';
    const place = bodyEl.firstElementChild ? keepPlace() : null; // (drawn again: what was there stood until now)
    bodyEl.innerHTML = failed + netWarn + statusAndSwitch
      + (account ? group('Sign in', /^<div class="set-row/.test(account) ? account : block('', '', account)) : '')
      + (cur.id === 'tidal' ? '<div id="tidalsignin"></div>' : '')
      + (cur.id === 'qobuz' ? '<div id="signin-qobuz"></div>' : '')
      + (!phone && cur.id === 'spotify' ? '<div id="signin-spotify"></div>' : '')
      + (!phone && cur.id === 'youtube' ? '<div id="signin-youtube"></div>' : '')
      + (cur.enabled && !cur.network_untrusted && (!cur.features || cur.features.includes('search')) && cur.status !== 'needs_config' && cur.status !== 'network_untrusted' && cur.status !== 'browser' && !/^not configured/.test(cur.status) && (cur.id !== 'qobuz' || cur.status === 'signed in') && (cur.id !== 'soundcloud' || /^(ready|signed in)/.test(cur.status)) && (cur.id !== 'bandcamp' || /^(ready|signed in)/.test(cur.status)) ? group('Use', row(`Search ${esc(cur.name)}`, `Opens the one search, scoped to ${esc(cur.name)}.`, `<button class="btn" id="ssearchall">${icon('search')} Search ${esc(cur.name)}</button>`) + (cur.id === 'radio' ? row('Browse and saved stations', 'Featured channels and your saved radio stations.', `<button class="btn" id="sbroweradio">${icon('radio')} Open Radio</button>`) : '')) : '')
      + (cur.enabled && cur.id === 'podcasts' ? '<div id="srcpodcasts"></div>' : '')
      + ((!phone || ytStreamHere()) && cur.id === 'youtube' ? '<div id="ytzones"></div>' : '')
      + (!phone && cur.id === 'bandcamp' ? '<div id="bcmode"></div>' : '')
      + (!phone && cur.id === 'spotify' ? '<div id="spotplay" hidden><h3 class="set-h sg-play-h">Other ways to play</h3><div id="splibrespot"></div><div id="spotsoloist"></div></div>' : '')
      + (!phone && cur.id === 'soundcloud' ? '<div id="scmode"></div>' : '')
      + '<div id="srcmine"></div>';
    if (place) place();
    if (failed) bodyEl.addEventListener('click', (e) => { if (!e.target.closest('#tidalin, #tbin, #tbfinish, #tfin, #qbin, #qbfinish, #spotin, #jamin, form[id$="paste"] button[type=submit]')) return; state.signinFailed = null; $$('.src-failed', bodyEl).forEach((n) => n.remove()); }, true);
    if ($('#tidalsignin', bodyEl)) signinChooser(tidalSigninCfg($('#tidalsignin', bodyEl)), tidalSi, tidalNo);
    if ($('#signin-qobuz', bodyEl)) qobuzSetup($('#signin-qobuz', bodyEl));
    if ($('#signin-spotify', bodyEl)) signinChooser(spotifySigninCfg($('#signin-spotify', bodyEl)));
    if ($('#signin-youtube', bodyEl)) api('GET', '/sources/youtube/unofficial').catch(() => ({})).then((u) => { const el = $('#signin-youtube', bodyEl); if (el && el.isConnected) signinChooser(youtubeSigninCfg(el, !!(u && u.enabled && (u.ytdlp || u.can_download)))); });
    $$('[data-src-on]', bodyEl).forEach((sw) => sw.onchange = async () => {
      const id = sw.dataset.srcOn; const want = sw.checked;
      try { await api('PUT', `/sources/${encodeURIComponent(id)}/enabled`, { enabled: want }); const sx = (state.sources || []).find((x) => x.id === id); if (sx) sx.enabled = want; if (id === 'youtube' && !want && ytStreamHere()) { clearPreload(); for (const q of state.browserQueue) if (ytOf(q.uri)) delete q.stream; const cur = state.browserQueue[state.browserIndex]; if (cur && ytOf(cur.uri)) { audio.pause(); useNative(false); audioEl.removeAttribute('src'); audioEl.load(); renderBar(); } } state.svcRankGen = (state.svcRankGen || 0) + 1; state.svcRank = null; applySourcesOff(); homeCache.clear(); toast(`${srcName(id)} ${want ? 'is on' : 'is off: hidden everywhere until you switch it on'}`); render(); } catch (e) { sw.checked = !want; toast(e.message, 'error'); }
    });
    const trustBtn = $('[data-trust-net]', bodyEl);
    if (trustBtn) trustBtn.onclick = () => busy(trustBtn, async () => { const svc = trustBtn.dataset.trustNet; await api('POST', `/sources/${encodeURIComponent(svc)}/trust-network`); state.sources = null; homeCache.clear(); toast('Network trusted for this server'); render(); });
    const sf = $('#subform', bodyEl); if (sf) sf.onsubmit = (e) => { e.preventDefault(); const f = new FormData(sf); busy($('#subconnect', bodyEl), async () => { const v = await api('PUT', '/sources/subsonic/server', { url: f.get('url'), user: f.get('user'), password: f.get('password') }); state.sources = null; toast(`Connected to ${v.name || 'your server'}`); render(); }, e); };
    const jff = $('#jfform', bodyEl); if (jff) jff.onsubmit = (e) => { e.preventDefault(); const f = new FormData(jff); busy($('#jfin', bodyEl), async () => { const v = await api('PUT', '/sources/jellyfin/server', { url: f.get('url'), user: f.get('user'), password: f.get('password') || '' }); state.sources = null; toast(`Signed in to ${v.server_name || 'Jellyfin'}`); render(); }, e); };
    const jfo = $('#jfout', bodyEl); if (jfo) jfo.onclick = () => busy(jfo, async () => { await api('DELETE', '/sources/jellyfin/server'); state.sources = null; toast('Signed out of Jellyfin'); render(); });
    const importServerPl = async (b, path) => {
      const had = document.activeElement === b; const gen = navGen;
      const act = watchAct(had, b); b.disabled = true;
      try {
        const r = await api('POST', path);
        const summary = r.playlist && r.playlist.summary;
        collectionMade(summary).catch(() => {});
        const skipped = r.skipped || 0;
        const omitted = r.omitted || 0;
        const oldWarn = $('#plimportwarn', bodyEl);
        if (oldWarn) oldWarn.remove();
        const sec = b.closest('section.section');
        const colName = (summary && summary.name) || 'collection';
        if (omitted > 0 && sec) {
          const note = document.createElement('p');
          note.id = 'plimportwarn';
          note.className = 'notice warn';
          note.setAttribute('role', 'status');
          note.textContent = `“${colName}” imported only the first ${countOf(r.imported, 'songs')}; ${countOf(omitted, 'songs')} beyond the 1,000-song limit ${omitted === 1 ? 'was' : 'were'} omitted.`;
          sec.insertBefore(note, sec.querySelector('.list'));
        }
        const notes = [
          skipped ? `${skipped} without an id skipped` : '',
          omitted ? `${countOf(omitted, 'songs')} beyond the 1,000-song limit omitted` : '',
        ].filter(Boolean).join(', ');
        toast(
          omitted
            ? `Partially imported “${colName}”: ${countOf(r.imported, 'songs')} (${notes})`
            : `Imported “${colName}”: ${countOf(r.imported, 'songs')}${notes ? `, ${notes}` : ''}`,
          omitted ? 'warn' : '',
          summary && summary.id ? { label: 'Open collection', run: () => setView('playlist', summary.id) } : null
        );
      }
      catch (e) { toast(e.message, 'error'); }
      finally {
        act.stop(); b.disabled = false;
        if (had && !act.acted() && gen === navGen && b.isConnected && lostFocus()) b.focus({ preventScroll: true });
      }
    };
    $$('[data-jfpl]', bodyEl).forEach((b) => b.onclick = () => importServerPl(b, `/sources/jellyfin/playlists/${encodeURIComponent(b.dataset.jfpl)}/import`));
    const sfg = $('#subforget', bodyEl); if (sfg) sfg.onclick = () => busy(sfg, async () => { await api('DELETE', '/sources/subsonic/server'); state.sources = null; toast('Server forgotten'); render(); });
    $$('[data-subpl]', bodyEl).forEach((b) => b.onclick = () => importServerPl(b, `/sources/subsonic/playlists/${encodeURIComponent(b.dataset.subpl)}/import`));
    const pxf = $('#plexform', bodyEl); if (pxf) pxf.onsubmit = (e) => { e.preventDefault(); const f = new FormData(pxf); busy($('#plexconnect', bodyEl), async () => { const v = await api('PUT', '/sources/plex/server', { url: f.get('url'), token: f.get('token') }); state.sources = null; toast(`Connected to ${v.server_name || 'Plex'}`); render(); }, e); };
    const pxo = $('#plexout', bodyEl); if (pxo) pxo.onclick = () => busy(pxo, async () => { await api('DELETE', '/sources/plex/server'); state.sources = null; toast('Plex server forgotten'); render(); });
    const pxp = $('#plexpin', bodyEl);
    if (pxp) pxp.onclick = async () => {
      pxp.disabled = true;
      const box = $('#plexpinstatus', bodyEl);
      try {
        const pin = await api('POST', '/sources/plex/pin');
        if (!live() || !box) return;
        let stopped = false; let errs = 0;
        const authHref = webUrl(pin.auth_url);
        box.innerHTML = `<p class="muted small">Finish signing in on Plex (code <strong>${esc(pin.code)}</strong>) ${authHref ? `<a class="btn ghost sm" id="plexpinopen" href="${esc(authHref)}" target="_blank" rel="noopener">${icon('external')} Open Plex</a> ` : ''}<button class="btn ghost sm" id="plexpinstop" type="button">Cancel</button></p>`;
        $('#plexpinstop', box).onclick = () => { stopped = true; box.innerHTML = ''; pxp.disabled = false; pxp.focus({ preventScroll: true }); };
        if (authHref) window.open(authHref, '_blank', 'noopener');
        const deadline = Date.now() + 180000;
        while (!stopped && live() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 2000));
          if (stopped || !live()) return;
          const st = await api('GET', `/sources/plex/pin/${encodeURIComponent(pin.id)}`).catch((e) => (
            e.status === 502 || (e.status >= 400 && e.status < 500 && e.status !== 429)
              ? { status: 'failed', error: e.message }
              : { status: 'retry', error: e.message }
          ));
          if (stopped || !live()) return;
          if (st.status === 'connected') { state.sources = null; toast(`Connected to ${(st.server && st.server.server_name) || 'Plex'}`); render(); return; }
          if (st.status === 'expired' || st.status === 'failed') { toast(st.error || 'Plex sign-in expired. Try again.', 'error'); box.innerHTML = ''; pxp.disabled = false; return; }
          if (st.status === 'retry') { if (++errs >= 5) { toast(st.error || 'Could not finish Plex sign-in. Try again.', 'error'); box.innerHTML = ''; pxp.disabled = false; return; } }
          else { errs = 0; }
        }
        if (!stopped && live()) { toast('Plex sign-in timed out. Try again.', 'error'); box.innerHTML = ''; pxp.disabled = false; }
      } catch (er) { toast(er.message, 'error'); pxp.disabled = false; }
    };
    const ji = $('#jamin', bodyEl); if (ji) ji.onclick = async () => { try { const r = await api('POST', '/sources/jamendo/login'); location.href = r.url; } catch (e) { toast(e.message, 'error'); } };
    const jo = $('#jamout', bodyEl); if (jo) jo.onclick = async () => { try { await api('POST', '/sources/jamendo/logout'); toast('Jamendo signed out'); render(); } catch (e) { toast(e.message, 'error'); } };
    const jm = $('#jamimport', bodyEl); if (jm) jm.onclick = async () => { jm.disabled = true; try { const r = await api('POST', '/sources/jamendo/collection/import'); toast(`${r.imported} Jamendo song${r.imported === 1 ? '' : 's'} added to Bookmarks`); } catch (e) { toast(e.message, 'error'); } jm.disabled = false; };
    const ssa = $('#ssearchall', bodyEl); if (ssa) ssa.onclick = () => { state.searchScope = cur.id; search.placeholder = `Search ${cur.name}…`; search.focus(); search.select(); if (search.value.trim()) runSearch(); else { const box = search.closest('.search') || search; box.classList.remove('nudge'); void box.offsetWidth; box.classList.add('nudge'); } };
    const sbr = $('#sbroweradio', bodyEl); if (sbr) sbr.onclick = () => setView('radio');
    const podBox = $('#srcpodcasts', bodyEl);
    if (podBox) mountPodcastsHub(podBox, { api, phone, live, isSettings: true });
    if (phone && !ytStreamHere()) return;
    // YouTube speakers / Phone YouTube audio
    const yz = $('#ytzones', bodyEl);
    if (yz) (async () => {
      let u; try { u = await api('GET', '/sources/youtube/unofficial'); } catch { yz.innerHTML = ''; return; }
      if (!yz.isConnected) return;
      const y = u.ytdlp; const usable = !!(y || u.can_download);
      if (!usable && !u.enabled) { yz.innerHTML = ''; return; }
      const title = phone ? 'Audio on this phone (unofficial)' : 'On your speakers (unofficial)';
      const head = phone ? 'YouTube audio (unofficial)' : 'On your speakers';
      const rows = [phone
        ? row(u.enabled ? 'Unofficial mode' : 'Before you enable', usable ? esc(u.warning) : 'YouTube runtime is not included in this build.', '')
        : row(title, usable ? esc(u.warning) : 'Unavailable on this machine. You can turn it off.', `<input type="checkbox" class="switch" role="switch" id="yzon" ${u.enabled ? 'checked' : ''} aria-label="${esc(title)}">`)];
      const showYtdlp = usable && (u.enabled || (y && y.from === 'downloaded') || !phone);
      if (showYtdlp) {
        rows.push(y
          ? row('yt-dlp', `${esc(y.version ? 'Version ' + y.version : 'Found')}: ${y.from === 'bundled' ? 'built into this app (updates from yt-dlp’s official GitHub releases)' : y.from === 'downloaded' ? (phone ? 'updated from yt-dlp’s official GitHub releases' : 'downloaded by this node') : y.from === 'config' ? 'set in the node config' : 'installed on this machine'}${y.from === 'bundled' ? '.' : ` (<code>${esc(y.path)}</code>).`}`, y.from === 'bundled' ? (u.enabled ? '<button class="btn ghost sm" id="yzupdate">Update yt-dlp</button>' : '') : y.from === 'downloaded' ? `${u.enabled ? '<button class="btn ghost sm" id="yzupdate">Update</button>' : ''}<button class="btn ghost sm" id="yzremove">${phone ? 'Remove update' : 'Remove'}</button>` : '')
          : row('yt-dlp', u.can_download ? 'Needed to play YouTube. The app downloads it from yt-dlp’s official GitHub releases and checks it against the release’s checksums.' : 'Needed to play YouTube on your speakers. Install yt-dlp on this machine, then reload this page.', u.can_download ? '<button class="btn primary sm" id="yzget">Download yt-dlp</button>' : ''));
        if (u.health) rows.push(row('Health', esc(u.health.ok ? `Working: ${u.health.detail}.` : `Last try: ${u.health.detail}`), `<span class="pill ${u.health.ok ? 'ok' : 'bad'}">${u.health.ok ? 'OK' : 'Problem'}</span>`));
      }
      yz.innerHTML = group(head, rows.join(''));
      const yzOn = $('#yzon', yz);
      if (yzOn) yzOn.onchange = async (e) => { try { await api('PUT', '/sources/youtube/unofficial', { enabled: e.target.checked }); const sx = (state.sources || []).find((x) => x.id === 'youtube'); if (sx) sx.enabled = e.target.checked; homeCache.clear(); toast(e.target.checked ? (phone ? 'YouTube audio is on' : 'YouTube can play on your speakers') : (phone ? 'YouTube is off' : `YouTube plays only ${hereOnly()}`)); } catch (er) { toast(er.message, 'error'); } render(); };
      const get = (b, msg) => busy(b, async () => { b.disabled = true; b.textContent = 'Downloading…'; try { await api('POST', '/sources/youtube/unofficial/ytdlp'); toast(msg); } finally { render(); } });
      const yg = $('#yzget', yz); if (yg) yg.onclick = () => get(yg, 'yt-dlp downloaded');
      const yu = $('#yzupdate', yz); if (yu) yu.onclick = () => get(yu, 'yt-dlp updated');
      const yr = $('#yzremove', yz); if (yr) yr.onclick = () => busy(yr, async () => { yr.disabled = true; try { await api('DELETE', '/sources/youtube/unofficial/ytdlp'); toast(phone ? 'Updated yt-dlp removed' : 'yt-dlp removed'); } finally { render(); } });
    })();
    if (phone) return;
    // Bandcamp
    const bcm = $('#bcmode', bodyEl);
    if (bcm) (async () => {
      let u; try { u = await api('GET', '/sources/bandcamp/unofficial'); } catch { bcm.innerHTML = ''; return; }
      if (!bcm.isConnected) return;
      const FMT = { flac: 'FLAC', alac: 'ALAC', 'aiff-lossless': 'AIFF', wav: 'WAV', 'mp3-320': 'MP3 320', 'mp3-v0': 'MP3 V0', 'aac-hi': 'AAC', vorbis: 'Ogg Vorbis' };
      const rows = [row('Bandcamp (unofficial)', esc(u.warning), `<input type="checkbox" class="switch" role="switch" id="bcon" ${u.enabled ? 'checked' : ''} aria-label="Bandcamp (unofficial)">`)];
      if (u.health && !u.health.ok) rows.push(`<div class="notice warn retry" role="status">Switched itself off: ${esc(u.health.detail)}. Bandcamp links still open on bandcamp.com.<div class="actions"><button class="btn sm" id="bcretry">Try again</button></div></div>`);
      if (u.enabled) {
        rows.push(u.signed_in
          ? row('Signed in', `Your Bandcamp collection${u.user ? ' (' + esc(u.user) + ')' : ''}. The sign-in stays on the node and never comes back.`, '<button class="btn ghost sm" id="bcout">Sign out</button>')
          : `<form class="set-row set-block" id="bcin"><div class="set-label"><div class="set-name">Your purchases</div>${help('To download what you bought: sign in on bandcamp.com in your browser, open its cookies for bandcamp.com and copy the value of the one named identity. The node checks it once with Bandcamp and keeps it like a sign-in. Search and streams work without it.')}</div><div class="set-body"><div class="toolbar"><input class="input" name="identity" type="password" placeholder="identity cookie value" autocomplete="off" spellcheck="false" aria-label="Bandcamp identity cookie" required><button class="btn" type="submit">Save</button></div></div></form>`);
        rows.push(row('Download format', `Bought music downloads into <code class="path">${esc(u.folder)}</code>, a library folder. When a release lacks this format, the best one it has is used.`, `<select class="input" id="bcfmt" aria-label="Bandcamp download format">${u.formats.map((f) => `<option value="${esc(f)}" ${f === u.format ? 'selected' : ''}>${esc(FMT[f] || f)}</option>`).join('')}</select>`));
        rows.push(row('Streams', 'What Bandcamp’s own player plays: MP3 128 kbit/s, full tracks where the artist allows it.', ''));
        if (u.health && u.health.ok) rows.push(row('Health', `Working: ${esc(u.health.detail)}.`, '<span class="pill ok">OK</span>'));
      }
      bcm.innerHTML = group('Unofficial mode', rows.join(''));
      const put = async (body, ok) => { try { await api('PUT', '/sources/bandcamp/unofficial', body); if (ok) toast(ok); } catch (e) { toast(e.message, 'error'); } render(); };
      $('#bcon', bcm).onchange = (e) => put({ enabled: e.target.checked }, e.target.checked ? 'Bandcamp is on' : 'Bandcamp is off');
      const br = $('#bcretry', bcm); if (br) br.onclick = () => put({ enabled: true }, 'Trying Bandcamp again');
      const bi = $('#bcin', bcm); if (bi) bi.onsubmit = (e) => { e.preventDefault(); return put({ identity: String(new FormData(bi).get('identity') || '').trim() }, 'Signed in to Bandcamp'); };
      const bo = $('#bcout', bcm); if (bo) bo.onclick = () => put({ identity: '' }, 'Signed out of Bandcamp');
      const bf = $('#bcfmt', bcm); if (bf) bf.onchange = () => put({ format: bf.value }, 'Download format saved');
    })();
    if (cur.id === 'bandcamp' && cur.enabled && cur.status === 'signed in') {
      const box = document.createElement('div'); box.id = 'bcmine'; stillLoading(box, 'Still loading from Bandcamp… the first time can take a while.', () => !!box.querySelector('[data-loading]')); box.innerHTML = '<p class="muted small" data-loading>Loading your Bandcamp collection…</p>'; ($('#srcmine', bodyEl) || bodyEl).appendChild(box);
      const draw = async () => {
        try {
          const [items, jobs] = await Promise.all([api('GET', '/sources/bandcamp/collection'), api('GET', '/sources/bandcamp/downloads')]);
          if (!box.isConnected) return;
          const job = Object.fromEntries(jobs.map((j) => [j.id, j]));
          const act = (p) => { const j = job[p.id]; if (j && !['done', 'failed'].includes(j.state)) return `<span class="muted small">${esc(j.state === 'downloading' && j.total ? `${Math.round(100 * j.bytes / j.total)}%` : j.state)}</span>`; if (j && j.state === 'failed') return `<span class="pill bad" title="${esc(j.error || '')}">Failed</span><button class="btn ghost sm" data-bcdl="${esc(p.id)}">Retry</button>`; if (p.downloaded || (j && j.state === 'done')) return '<span class="pill ok">In your library</span>'; return p.downloadable ? `<button class="btn sm" data-bcdl="${esc(p.id)}">${icon('download')} Download</button>` : '<span class="muted small">no download</span>'; };
          box.innerHTML = `<section class="section"><div class="section-head"><h3>Your purchases</h3><span class="muted small">${countOf(items.length, 'items')}</span></div>${items.length ? `<div class="list">${items.map((p) => `<div class="list-row ${p.item ? 'clickable' : ''}" ${p.item ? `data-sitem="${esc(p.item)}"` : ''}>${srcThumb(p.title, p.image)}<div class="grow"><div class="name">${esc(p.title)}</div><div class="sub">${esc(p.artist || '')}</div></div><span class="muted small">${esc(homeKind(p))}</span>${act(p)}</div>`).join('')}</div>` : '<p class="muted">Nothing bought on Bandcamp yet.</p>'}</section>`;
          $$('[data-sitem]', box).forEach((b) => b.onclick = (e) => { if (e.target.closest('button')) return; setView('source-item', { source: 'bandcamp', id: b.dataset.sitem }); });
          $$('[data-bcdl]', box).forEach((b) => b.onclick = async (e) => { e.stopPropagation(); b.disabled = true; try { await api('POST', `/sources/bandcamp/collection/${encodeURIComponent(b.dataset.bcdl)}/download`); toast('Downloading into your library'); } catch (er) { toast(er.message, 'error'); } draw(); });
          if (jobs.some((j) => !['done', 'failed'].includes(j.state))) setTimeout(draw, 2000);
        } catch (e) { if (box.isConnected) box.innerHTML = `<p class="muted small">Bandcamp collection: ${esc(e.message)}</p>`; }
      };
      draw();
    }
    // Spotify Soloist + librespot + collection
    const spotPlayShown = () => { const box = $('#spotplay', bodyEl); if (box) box.hidden = !$$('#splibrespot > *, #spotsoloist > *', box).length; };
    const slo = $('#spotsoloist', bodyEl);
    if (slo) (async () => {
      let u; try { u = await api('GET', '/sources/spotify/soloist'); } catch { slo.innerHTML = ''; spotPlayShown(); return; }
      if (!slo.isConnected) return;
      const b = u.soloist;
      if (!u.enabled && !u.running && !(u.supported && u.sound_output && (b || u.can_download))) { slo.innerHTML = ''; spotPlayShown(); return; }
      const rows = [row('Spotify Soloist', 'Spotify’s own player, on this machine’s speakers (not the node’s zones). Its key needs Spotify Premium.', `<input type="checkbox" class="switch" role="switch" id="slon" ${u.enabled ? 'checked' : ''} ${u.supported ? '' : 'disabled'} aria-label="Spotify Soloist">`)];
      const noPlay = !u.running && !(u.supported && u.sound_output);
      if (noPlay) rows.push('<div class="notice" role="status">This machine has no sound output Soloist can play on.</div>');
      if (!noPlay) {
        if (u.health && !u.health.ok) rows.push(`<div class="notice warn retry" role="status">${esc(u.health.detail)}<div class="actions"><button class="btn sm" id="slretry">Try again</button></div></div>`);
        if (u.enabled && u.waiting_for) rows.push(`<div class="notice" role="status">Switched on, waiting for ${esc(u.waiting_for)}.</div>`);
        const stateText = !u.running ? (u.enabled ? 'Not running.' : 'Off.') : u.paired === false ? `Running as “${esc(u.device_name)}”. Nobody has picked it yet: open a Spotify app on this network, choose this device from the device picker and press play.` : u.paired ? `Running as “${esc(u.device_name)}”, paired with a Spotify account.` : `Starting as “${esc(u.device_name)}”…`;
        rows.push(row('Status', stateText, u.running ? '<span class="pill ok">Running</span><button class="btn ghost sm" id="slrestart">Restart</button>' : u.enabled ? '<span class="pill">Waiting</span>' : '<span class="pill">Off</span>'));
        if (u.running && u.now && u.now.title) {
          const n = u.now; const who = [n.artists.join(', '), n.album].filter(Boolean).join(' · ');
          rows.push(row(n.status === 'paused' ? 'Paused' : n.status === 'playing' ? 'Playing on this machine' : 'Loaded', `${esc(n.title)}${who ? ' · ' + esc(who) : ''}${n.volume != null ? ` · volume ${n.volume}` : ''}`, `<button class="btn ghost sm" id="slprev" aria-label="Previous">${icon('prev')}</button><button class="btn sm" id="sltoggle">${n.status === 'playing' ? 'Pause' : 'Play'}</button><button class="btn ghost sm" id="slnext" aria-label="Next">${icon('next')}</button>`));
        }
        rows.push(`<form class="set-row set-block" id="slkey"><div class="set-label"><div class="set-name">Your Soloist API key</div>${help('Each person makes their own key, with a Spotify Premium account, at developer.spotify.com › Dashboard › Spotify Soloist API Key (accept Spotify’s terms, then Generate). The node keeps it like a sign-in and never shows it again. Soloist takes the key only on its command line, so other users of this machine can see it while Soloist runs.')}</div><div class="set-body"><div class="toolbar">${u.key_set ? `<span class="pill ok">Saved</span><button type="button" class="btn ghost sm" id="slkeychange">Change</button><button type="button" class="btn ghost sm" id="slkeyforget">Forget</button>` : ''}<input class="input" name="key" type="password" placeholder="Soloist API key" autocomplete="off" spellcheck="false" aria-label="Spotify Soloist API key" ${u.key_set ? 'hidden' : 'required'}><button class="btn" type="submit" ${u.key_set ? 'hidden' : ''}>Save</button></div></div></form>`);
        rows.push(`<form class="set-row set-block" id="sldev"><div class="set-label"><div class="set-name">Device</div>${help('The name Spotify apps show for this machine, and, with PipeWire, which output Soloist uses (a node name or id; empty means the system default).')}</div><div class="set-body"><div class="toolbar"><input class="input" name="name" placeholder="Device name" maxlength="64" autocomplete="off" aria-label="Spotify Connect device name" value="${esc(u.device_name)}"><input class="input" name="pw" placeholder="PipeWire output (optional)" autocomplete="off" spellcheck="false" aria-label="PipeWire output" value="${esc(u.pipewire_device || '')}"><button class="btn" type="submit">Save</button></div></div></form>`);
        rows.push(b
          ? row('Soloist', `${esc(b.version ? b.version : 'Found')}: ${b.from === 'downloaded' ? `downloaded by this node${u.downloaded_at ? ' on ' + new Date(u.downloaded_at * 1000).toLocaleDateString() : ''}` : b.from === 'config' ? 'set in the node config' : 'installed on this machine'} (<code>${esc(b.path)}</code>). Spotify’s builds stop working 90 days after they were made.`, b.from === 'downloaded' ? '<button class="btn ghost sm" id="slupdate">Update</button><button class="btn ghost sm" id="slremove">Remove</button>' : '')
          : row('Soloist', u.can_download ? 'The node downloads Spotify’s build for this machine from Spotify’s own servers, when you ask. Spotify publishes no checksums; the node checks that the download runs. By using it you accept Spotify’s Terms and Conditions of Use.' : 'Spotify offers no build for this machine here. Install Soloist yourself and point <code>[spotify] soloist</code> in the node config at it, then reload this page.', u.can_download ? '<button class="btn primary sm" id="slget">Download Soloist</button>' : ''));
      }
      slo.innerHTML = subGroup('Spotify Soloist', rows.join('')); spotPlayShown();
      const put = async (body, ok) => { try { await api('PUT', '/sources/spotify/soloist', body); if (ok) toast(ok); } catch (e) { toast(e.message, 'error'); } render(); };
      $('#slon', slo).onchange = (e) => put({ enabled: e.target.checked }, e.target.checked ? 'Spotify Soloist is on' : 'Spotify Soloist is off');
      const sr = $('#slretry', slo); if (sr) sr.onclick = () => put({ enabled: true }, 'Starting Spotify Soloist again');
      const srs = $('#slrestart', slo); if (srs) srs.onclick = () => put({ enabled: true }, 'Restarting Spotify Soloist');
      const kf = $('#slkey', slo); if (kf) kf.onsubmit = (e) => { e.preventDefault(); return put({ api_key: String(new FormData(kf).get('key') || '').trim() }, 'Soloist API key saved'); };
      const kc = $('#slkeychange', slo); if (kc) kc.onclick = () => { kf.querySelectorAll('[hidden]').forEach((x) => { x.hidden = false; }); kc.hidden = true; kf.querySelector('input').focus(); };
      const kg = $('#slkeyforget', slo); if (kg) kg.onclick = () => put({ api_key: '' }, 'Soloist API key forgotten');
      const df = $('#sldev', slo); if (df) df.onsubmit = (e) => { e.preventDefault(); const f = new FormData(df); return put({ device_name: String(f.get('name') || '').trim(), pipewire_device: String(f.get('pw') || '').trim() }, 'Device saved'); };
      const get = async (btn, msg) => { btn.disabled = true; btn.textContent = 'Downloading…'; try { await api('POST', '/sources/spotify/soloist/binary'); toast(msg); } catch (er) { toast(er.message, 'error'); } render(); };
      const sg = $('#slget', slo); if (sg) sg.onclick = () => get(sg, 'Soloist downloaded');
      const su = $('#slupdate', slo); if (su) su.onclick = () => get(su, 'Soloist updated');
      const sv = $('#slremove', slo); if (sv) sv.onclick = async () => { try { await api('DELETE', '/sources/spotify/soloist/binary'); toast('Soloist removed'); } catch (er) { toast(er.message, 'error'); } render(); };
      const ctl = async (command) => { try { await api('POST', '/sources/spotify/soloist/control', { command }); } catch (er) { toast(er.message, 'error'); } render(); };
      const st = $('#sltoggle', slo); if (st) st.onclick = () => ctl(u.now && u.now.status === 'playing' ? 'pause' : 'play');
      const sp = $('#slprev', slo); if (sp) sp.onclick = () => ctl('prev');
      const sn = $('#slnext', slo); if (sn) sn.onclick = () => ctl('next');
    })();
    const lso = $('#splibrespot', bodyEl);
    if (lso) (async () => {
      let u, si; try { [u, si] = await Promise.all([api('GET', '/sources/spotify/librespot'), api('GET', '/sources/spotify/signin')]); } catch { lso.innerHTML = ''; spotPlayShown(); return; }
      if (!lso.isConnected) return;
      const b = u.librespot; const lsd = (si.details && si.details.librespot) || {};
      const lsIn = si.in_use && /^librespot/.test(si.in_use.way) ? si.in_use : lsd.signed_in ? { way: lsd.credentials_from ? 'librespot-file' : 'librespot', user: lsd.user, label: lsd.credentials_from ? 'librespot, from a credentials file' : 'librespot, picked in a Spotify app' } : null;
      if ((!b || !u.supported) && !lsIn) { lso.innerHTML = ''; spotPlayShown(); return; }
      const gone = !b || !u.supported;
      const rows = [row('librespot', `Plays into one of the node’s zones: pick it in a Spotify app on this network. ${esc(splitNote(u.warning)[0])}`, `<input type="checkbox" class="switch" role="switch" id="lson" ${u.enabled ? 'checked' : ''} aria-label="librespot">`)];
      if (lsIn) rows.push(row(`Signed in as ${esc(lsIn.user || 'your Spotify account')}`, esc(lsIn.label), '<button class="btn ghost sm" id="lsout">Sign out</button>'));
      if (gone) rows.push('<div class="notice" role="status">librespot isn’t installed on this machine.</div>');
      if (!gone && u.health && !u.health.ok) rows.push(`<div class="notice warn retry" role="status">${esc(u.health.detail)}<div class="actions"><button class="btn sm" id="lsretry">Try again</button></div></div>`);
      if (!gone && u.enabled && u.waiting_for) rows.push(`<div class="notice" role="status">Switched on, waiting for ${esc(u.waiting_for)}.</div>`);
      if (!gone) {
        rows.push(row('Program', `${esc(b.version || 'Found')}: ${b.from === 'config' ? 'set in the node config' : b.from === 'data' ? 'in the node’s bin folder' : 'installed on this machine'} (<code>${esc(b.path)}</code>).`, ''));
        const zoneOpts = u.zones.map((z) => `<option value="zone:${esc(z.id)}" ${u.output === 'zone' && u.zone_id === z.id ? 'selected' : ''}>Zone: ${esc(z.name)}</option>`).join('');
        rows.push(`<form class="set-row set-block" id="lsdev"><div class="set-label"><div class="set-name">Device and output</div>${help('The name Spotify apps show, and where the sound goes: this machine’s own sound output, or one of the node’s zones (librespot then pipes its audio into the node, and the zone starts, pauses and stops with it).')}</div><div class="set-body"><div class="toolbar"><input class="input" name="name" maxlength="64" placeholder="Device name" autocomplete="off" aria-label="librespot device name" value="${esc(u.device_name)}"><select class="input" name="out" aria-label="librespot output"><option value="local" ${u.output === 'local' ? 'selected' : ''}>This machine’s sound</option>${zoneOpts}</select><button class="btn" type="submit">Save</button></div></div></form>`);
        rows.push(row('Status', !u.running ? (u.enabled ? 'Not running.' : 'Off.') : `Running as “${esc(u.device_name)}”${u.user ? `, picked by ${esc(u.user)}` : '. Pick it in a Spotify app on this network'}.${u.now && u.now.title ? ` ${u.now.status === 'paused' ? 'Paused' : 'Playing'}: ${esc(u.now.title)}${u.now.artists && u.now.artists.length ? ' · ' + esc(u.now.artists.join(', ')) : ''}.` : ''}`, u.running ? '<span class="pill ok">Running</span>' : `<span class="pill">${u.enabled ? 'Waiting' : 'Off'}</span>`));
      }
      if (!lsIn && !gone) rows.push(`<details class="small set-row set-block" id="lsfile"><summary>Signed in with another librespot? Use its credentials.json</summary><div class="stack"><form class="stack" id="lsfilepick"><div class="toolbar"><input class="input" type="file" name="file" aria-label="credentials.json" accept=".json,application/json"><button class="btn sm" type="submit">Use this file</button></div></form><form class="stack" id="lsfilepaste"><textarea class="input" name="text" rows="3" aria-label="credentials.json contents" placeholder='{"username": …, "auth_type": …, "auth_data": …}' autocomplete="off" spellcheck="false" required></textarea><div class="toolbar"><button class="btn sm" type="submit">Use it</button><span class="muted small">Kept readable by the node only.</span></div></form><div class="notice warn" role="alert" id="lsfileerr" hidden></div></div></details>`);
      lso.innerHTML = subGroup('librespot', rows.join('')); spotPlayShown();
      const put = async (body, ok) => { try { await api('PUT', '/sources/spotify/librespot', body); if (ok) toast(ok); } catch (e) { toast(e.message, 'error'); } render(); };
      const lsImport = async (text) => { const err = $('#lsfileerr', lso); err.hidden = true; try { await api('POST', '/sources/spotify/signin/import', { text }); toast('librespot signed in'); render(); } catch (e) { err.textContent = e.message; err.hidden = false; } };
      const lfp = $('#lsfilepick', lso); if (lfp) lfp.onsubmit = async (e) => { e.preventDefault(); const file = lfp.querySelector('input[type=file]').files[0]; if (!file) { toast('Pick the file first', 'error'); return; } return lsImport(await file.text()); };
      const lfs = $('#lsfilepaste', lso); if (lfs) lfs.onsubmit = (e) => { e.preventDefault(); return lsImport(lfs.querySelector('textarea').value); };
      const lo = $('#lsout', lso); if (lo) lo.onclick = async () => { try { await api('DELETE', `/sources/spotify/signin?way=${encodeURIComponent(lsIn.way)}`); toast('librespot signed out'); } catch (e) { toast(e.message, 'error'); } render(); };
      $('#lson', lso).onchange = (e) => put({ enabled: e.target.checked }, e.target.checked ? 'librespot is on' : 'librespot is off');
      const lr = $('#lsretry', lso); if (lr) lr.onclick = () => put({ enabled: true }, 'Starting librespot again');
      const ld = $('#lsdev', lso); if (ld) ld.onsubmit = (e) => { e.preventDefault(); const f = new FormData(ld); const out = String(f.get('out') || 'local'); return put({ device_name: String(f.get('name') || '').trim(), output: out === 'local' ? 'local' : 'zone', zone_id: out.startsWith('zone:') ? out.slice(5) : '' }, 'librespot saved'); };
    })();
    const scm = $('#scmode', bodyEl);
    if (scm) (async () => {
      let u; try { u = await api('GET', '/sources/soundcloud/unofficial'); } catch { scm.innerHTML = ''; return; }
      if (!scm.isConnected) return;
      const broke = u.health && !u.health.ok;
      const rows = [`<p class="sg-lead" data-sg="lead">Search and play SoundCloud here; your likes and playlists with your sign-in token. Needs a SoundCloud web client ID.</p>`, row('SoundCloud (unofficial)', esc(splitNote(u.warning)[0]), `<input type="checkbox" class="switch" role="switch" id="scon" ${u.enabled ? 'checked' : ''} aria-label="SoundCloud (unofficial)">`)];
      if (broke) rows.push(`<div class="notice warn retry" role="status">Switched itself off: ${esc(u.health.detail)}. SoundCloud links still open on soundcloud.com.<div class="actions"><button class="btn sm" id="scretry">Try again</button></div></div>`);
      if (u.client_from) rows.push(row('Client ID', `<code class="path">${esc(u.client_id || '')}</code> · ${u.client_from === 'config' ? 'set in the node config.' : 'set here.'}`, `${u.client_from === 'settings' ? '<button class="btn ghost sm" id="scclientchange">Change</button><button class="btn ghost sm" id="scclientforget">Forget</button>' : ''}`));
      rows.push(`<form class="set-row set-block" id="scclient" ${u.client_from ? 'hidden' : ''}><div class="set-label"><div class="set-name">Client ID</div>${help('A SoundCloud web client ID you are allowed to use; SoundCloud stays off until one is set.')}</div><div class="set-body"><div class="toolbar"><input class="input" name="id" placeholder="Client ID" autocomplete="off" spellcheck="false" aria-label="SoundCloud client ID" required><button class="btn" type="submit">Save</button></div></div></form>`);
      if (u.client_from) {
        rows.push(u.signed_in
          ? row(`Signed in as ${esc(u.user || 'your SoundCloud account')}`, 'Your likes and playlists, below.', '<button class="btn ghost sm" id="sctokenforget">Sign out</button>', 'sg-in')
          : `<form class="set-row set-block" id="sctoken"><div class="set-label"><div class="set-name">Your likes and playlists</div>${help('Optional: the sign-in token your browser uses on soundcloud.com. Checked once, never shown again.')}</div><div class="set-body"><div class="toolbar"><input class="input" name="token" type="password" placeholder="Sign-in token (optional)" autocomplete="off" spellcheck="false" aria-label="SoundCloud sign-in token" required><button class="btn" type="submit">Save</button></div></div></form>`);
        rows.push(row('Streams', 'MP3 as SoundCloud serves it, progressive or stitched from HLS. Tracks SoundCloud encrypts (Go+) are skipped; a track SoundCloud only snips plays its 30-second preview.', ''));
        if (u.health && u.health.ok) rows.push(row('Health', `Working: ${esc(u.health.detail)}.`, '<span class="pill ok">OK</span>'));
      }
      scm.innerHTML = group('Unofficial mode', rows.join(''));
      const put = async (body, ok) => { try { await api('PUT', '/sources/soundcloud/unofficial', body); if (ok) toast(ok); } catch (e) { toast(e.message, 'error'); } render(); };
      $('#scon', scm).onchange = (e) => put({ enabled: e.target.checked }, e.target.checked ? 'SoundCloud is on' : 'SoundCloud is off');
      const sr = $('#scretry', scm); if (sr) sr.onclick = () => put({ enabled: true }, 'Trying SoundCloud again');
      const cf = $('#scclient', scm); if (cf) cf.onsubmit = (e) => { e.preventDefault(); return put({ client_id: String(new FormData(cf).get('id') || '').trim() }, 'SoundCloud client saved'); };
      const cc = $('#scclientchange', scm); if (cc) cc.onclick = () => { cf.hidden = false; cf.querySelector('input').focus(); };
      const cg = $('#scclientforget', scm); if (cg) cg.onclick = () => put({ client_id: '' }, 'SoundCloud client forgotten');
      const tf = $('#sctoken', scm); if (tf) tf.onsubmit = (e) => { e.preventDefault(); return put({ token: String(new FormData(tf).get('token') || '').trim() }, 'Signed in to SoundCloud'); };
      const tg = $('#sctokenforget', scm); if (tg) tg.onclick = () => put({ token: '' }, 'Signed out of SoundCloud');
    })();
    const srcRetryDone = (box, retrySel = null) => { if (srcRetryHold && srcRetryHold.id === box.id && srcRetryHold.gen === navGen) { const fn = srcRetryHold.fn; srcRetryHold = null; fn(retrySel, box); } };
    const srcMineFailed = (box, id, msg) => {
      if (!box.isConnected) return;
      box.innerHTML = failedHtml({ message: msg }, id);
      const sr = $(`#${id}`, box);
      if (sr) sr.onclick = () => { srcRetryHold = { id: box.id, gen: navGen, fn: holdFocus(box) }; return render(); };
      srcRetryDone(box, `#${id}`);
    };
    if (cur.id === 'soundcloud' && cur.enabled && cur.status === 'signed in') {
      const box = document.createElement('div'); box.id = 'scmine'; stillLoading(box, 'Still loading from SoundCloud… the first time can take a while.', () => !!box.querySelector('[data-loading]')); box.innerHTML = '<p class="muted small" data-loading>Loading your SoundCloud likes…</p>'; ($('#srcmine', bodyEl) || bodyEl).appendChild(box);
      (async () => {
        try {
          const [likes, pls] = await Promise.all([api('GET', '/sources/soundcloud/likes'), api('GET', '/sources/soundcloud/playlists')]);
          if (!box.isConnected) return;
          const hit = (h) => `<div class="list-row clickable" data-sitem="${esc(h.id)}">${srcThumb(h.title, h.image)}<div class="grow"><div class="name">${esc(h.title)}</div><div class="sub">${esc([h.creator, h.year].filter(Boolean).join(' · '))}</div></div><span class="muted small">${esc(h.kind === 'item' ? 'set' : homeKind(h))}</span></div>`;
          box.innerHTML = `<section class="section"><div class="section-head"><h3>Your likes</h3><span class="muted small">${countOf(likes.tracks.length, 'songs')} · ${countOf(likes.playlists.length, 'sets')}</span><button class="btn sm" id="scfav" title="Bookmark them here too, by their SoundCloud link">${icon('bookmark')} Import as bookmarks</button></div>${likes.tracks.length || likes.playlists.length ? `<div class="list">${likes.playlists.slice(0, 20).map(hit).join('')}${likes.tracks.slice(0, 50).map(hit).join('')}</div>` : '<p class="muted">Nothing liked on SoundCloud yet.</p>'}</section>
            <section class="section"><div class="section-head"><h3>Your playlists</h3><span class="muted small">import one as a private Pubky collection</span></div>${pls.length ? `<div class="list">${pls.map((p) => `<div class="list-row"><div class="grow"><div class="name">${esc(p.name)}</div><div class="sub">${countOf(p.items, 'songs')}${p.description ? ' · ' + esc(p.description) : ''}</div></div><button class="btn sm" data-scpl="${esc(p.id)}" aria-label="Import ${esc(p.name || 'playlist')}" ${importing.has(`soundcloud:${p.id}`) ? 'disabled' : ''}>${icon('download')} Import</button></div>`).join('')}</div>` : '<p class="muted">No sets of your own on SoundCloud.</p>'}</section>`;
          $$('[data-sitem]', box).forEach((b) => b.onclick = () => setView('source-item', { source: 'soundcloud', id: b.dataset.sitem }));
          $('#scfav', box).onclick = async () => { try { const r = await api('POST', '/sources/soundcloud/likes/import'); toast(`${r.imported} bookmarks imported${r.skipped ? `, ${r.skipped} skipped` : ''}`); loadFavourites().catch(() => {}); } catch (e) { toast(e.message, 'error'); } };
          $$('[data-scpl]', box).forEach((b) => b.onclick = () => importPlaylist(b, 'soundcloud', b.dataset.scpl));
          srcRetryDone(box);
        } catch (e) { srcMineFailed(box, 'scmineretry', `SoundCloud likes: ${e.message}`); }
      })();
    }
    if (spot && spot.signed_in && cur.enabled) {
      const box = document.createElement('div'); box.id = 'spotmine'; stillLoading(box, 'Still loading from Spotify… the first time can take a while.', () => !!box.querySelector('[data-loading]')); box.innerHTML = '<p class="muted small" data-loading>Loading your Spotify library…</p>'; ($('#srcmine', bodyEl) || bodyEl).appendChild(box);
      (async () => {
        try {
          const [col, pls, devs] = await Promise.all([api('GET', '/sources/spotify/collection'), api('GET', '/sources/spotify/playlists'), api('GET', '/sources/spotify/devices').catch((e) => ({ failed: e }))]);
          if (!box.isConnected) return;
          const albums = col.items.filter((h) => h.kind === 'album'); const tracks = col.items.filter((h) => h.kind === 'track');
          const hit = (h) => `<div class="list-row clickable" data-sitem="${esc(h.id)}">${srcThumb(h.title, h.image)}<div class="grow"><div class="name">${esc(h.title)}${h.library_track_id || h.library_album_id ? ' <span class="pill ok">in library</span>' : ''}</div><div class="sub">${esc([h.creator, h.year].filter(Boolean).join(' · '))}</div></div><span class="muted small">${esc(homeKind(h))}</span><button class="icon-btn" data-splay="${esc(h.id)}" title="Play on Spotify" aria-label="Play ${h.kind === 'album' ? `the album ${esc(h.title || '')}`.trim() : esc(h.title || 'this')} on Spotify">${icon('play')}</button></div>`;
          box.innerHTML = `<section class="section"><div class="section-head"><h3>Your devices</h3><span class="muted small">Spotify Connect</span></div>${devs.length ? `<div class="chips">${devs.map((d) => `<span class="chip ${d.is_active ? 'on' : ''}">${esc(d.name)} <span class="muted">${esc(d.type)}${d.is_active ? ' · active' : ''}</span></span>`).join('')}</div>` : devs.failed ? failedHtml({ message: `Couldn’t read your Spotify devices: ${devs.failed.message}` }, 'spdevretry') : '<p class="muted small">No Spotify device online. Open Spotify on a phone, computer or speaker and it appears here.</p>'}</section>
            <section class="section"><div class="section-head"><h3>Your library</h3><span class="muted small">${countOf(tracks.length, 'songs')} · ${countOf(albums.length, 'albums')}</span><button class="btn sm" id="spotfav" title="Bookmark them here too, by ISRC where Spotify has one">${icon('bookmark')} Import as bookmarks</button></div>${albums.length || tracks.length ? `<div class="list">${albums.slice(0, 20).map(hit).join('')}${tracks.slice(0, 50).map(hit).join('')}</div>` : '<p class="muted">Nothing saved on Spotify yet.</p>'}</section>
            <section class="section"><div class="section-head"><h3>Your playlists</h3><span class="muted small">import one as a private Pubky collection</span></div>${pls.length ? `<div class="list">${pls.map((p) => `<div class="list-row">${srcThumb(p.name, p.image)}<div class="grow"><div class="name">${esc(p.name)}</div><div class="sub">${countOf(p.items, 'songs')}${p.description ? ' · ' + esc(p.description) : ''}</div></div><button class="btn sm" data-spl="${esc(p.id)}" aria-label="Import ${esc(p.name || 'playlist')}" ${importing.has(`spotify:${p.id}`) ? 'disabled' : ''}>${icon('download')} Import</button></div>`).join('')}</div>` : '<p class="muted">No playlists on Spotify.</p>'}</section>`;
          $$('[data-sitem]', box).forEach((b) => b.onclick = () => setView('source-item', { source: 'spotify', id: b.dataset.sitem }));
          $$('[data-splay]', box).forEach((b) => b.onclick = (e) => { e.stopPropagation(); spotifyPlay([b.dataset.splay], b, pressAsk()); });
          { const dr = $('#spdevretry', box); if (dr) dr.onclick = (ev) => busy(dr, () => render(), ev); }
          $('#spotfav', box).onclick = async () => { try { const r = await api('POST', '/sources/spotify/collection/import'); toast(`${r.imported} bookmarks imported${r.skipped ? `, ${r.skipped} skipped` : ''}`); loadFavourites().catch(() => {}); } catch (e) { toast(e.message, 'error'); } };
          $$('[data-spl]', box).forEach((b) => b.onclick = () => importPlaylist(b, 'spotify', b.dataset.spl));
          srcRetryDone(box);
        } catch (e) { srcMineFailed(box, 'spretry', `Spotify library: ${e.message}`); }
      })();
    }
    if (tidal && tidal.signed_in && cur.enabled) {
      const box = document.createElement('div'); box.id = 'tidalmine'; box.innerHTML = '<div id="tidalcol"></div><div id="tidalpls"></div>'; ($('#srcmine', bodyEl) || bodyEl).appendChild(box);
      const memo = `pm.srcmine.tidal.${(state.me && state.me.key) || 'owner'}`;
      let kept = null; try { kept = JSON.parse(localStorage.getItem(memo) || 'null'); } catch { kept = null; }
      const hit = (h) => `<div class="list-row clickable" data-sitem="${esc(h.id)}">${srcThumb(h.title, h.image)}<div class="grow"><div class="name">${esc(h.title)}</div><div class="sub">${esc([h.creator, h.year].filter(Boolean).join(' · '))}</div></div><span class="muted small">${esc(homeKind(h))}</span></div>`;
      const failedT = (what, err) => `<section class="section"><div class="section-head"><h3>${what}</h3></div><p class="muted small">Couldn’t load it: ${esc(err)} <button class="btn sm again" type="button" data-tretry>Try again</button></p></section>`;
      const view = { col: kept && kept.col, pls: kept && kept.pls, fresh: { col: false, pls: false }, colErr: null, plsErr: null, slow: false, topKey: null };
      const colHtml = (col) => view.colErr && !col ? failedT('Your collection', view.colErr) : col ? `<section class="section"><div class="section-head"><h3>Your collection</h3><span class="muted small">${countOf(col.nTracks, 'songs')} · ${countOf(col.nAlbums, 'albums')}</span><button class="btn sm" id="tidalfav" title="Bookmark them here too: by ISRC where TIDAL has one, else by the TIDAL link">${icon('bookmark')} Import as bookmarks</button></div>${col.albums.length || col.tracks.length ? `<div class="list">${col.albums.map(hit).join('')}${col.tracks.map(hit).join('')}</div>` : '<p class="muted">Nothing in your TIDAL collection yet.</p>'}</section>`
        : '<section class="section"><div class="section-head"><h3>Your collection</h3></div><p class="muted small" data-loading>Loading your TIDAL collection…</p></section>';
      const plsHtml = (pls) => view.plsErr && !pls ? failedT('Your playlists', view.plsErr) : pls ? `<section class="section"><div class="section-head"><h3>Your playlists</h3><span class="muted small">import one as a private Pubky collection</span></div>${pls.length ? `<div class="list">${pls.map((p) => `<div class="list-row"><div class="grow"><div class="name">${esc(p.name)}</div><div class="sub">${countOf(p.items, 'songs')}${p.description ? ' · ' + esc(p.description) : ''}</div></div><button class="btn sm" data-tpl="${esc(p.id)}" aria-label="Import ${esc(p.name || 'playlist')}" ${importing.has(`tidal:${p.id}`) ? 'disabled' : ''}>${icon('download')} Import</button></div>`).join('')}</div>` : '<p class="muted">No playlists of your own on TIDAL.</p>'}</section>`
        : '<section class="section"><div class="section-head"><h3>Your playlists</h3></div><p class="muted small" data-loading>Loading your TIDAL playlists…</p></section>';
      const top = document.createElement('p'); top.className = 'muted small srcmine-status'; top.setAttribute('role', 'status'); bodyEl.prepend(top);
      const drawTop = () => {
        if (!top.isConnected) return;
        const done = view.fresh.col && view.fresh.pls; const err = view.colErr || view.plsErr;
        const k = done ? (err ? `e:${err}` : 'done') : `l:${view.slow}`; if (k === view.topKey) return; view.topKey = k;
        if (done && !err) { top.hidden = true; top.innerHTML = ''; return; }
        top.hidden = false;
        top.innerHTML = done
          ? `<span class="warn-text">Couldn’t ${kept ? 'update' : 'load'} your TIDAL collection: ${esc(err)}</span>${kept ? ' Showing the last copy.' : ''} <button class="btn sm again" type="button" data-tretry>Try again</button>`
          : `<span class="spin" aria-hidden="true"></span> ${kept ? 'Updating your TIDAL collection' : 'Loading your TIDAL collection'}${view.slow ? '… the first time after a restart can take a while' : '…'} <a href="#tidalmine" data-jump>${kept ? 'Show the last copy' : 'Show'}</a>`;
        const j = $('[data-jump]', top); if (j) j.onclick = (e) => { e.preventDefault(); box.scrollIntoView({ behavior: glide(), block: 'start' }); };
        const t = $('[data-tretry]', top); if (t) t.onclick = () => render();
      };
      const snapSrcFocus = (el, attrs) => {
        const a = document.activeElement;
        if (!a || !el.contains(a)) return null;
        if (a.id) return () => $(`#${CSS.escape(a.id)}`, el);
        for (const k of attrs) if (a.hasAttribute(k)) { const v = a.getAttribute(k); return () => $$(`[${k}]`, el).find((x) => x.getAttribute(k) === v); }
        return null;
      };
      const drawCol = () => {
        const el = $('#tidalcol', box); if (!el || !box.isConnected) return;
        const pick = snapSrcFocus(el, ['data-sitem', 'data-tretry']);
        el.innerHTML = colHtml(view.col);
        $$('[data-sitem]', el).forEach((b) => b.onclick = () => setView('source-item', { source: 'tidal', id: b.dataset.sitem }));
        const fav = $('#tidalfav', el); if (fav) fav.onclick = async () => { try { const r = await api('POST', '/sources/tidal/collection/import'); toast(`${r.imported} bookmarks imported${r.skipped ? `, ${r.skipped} skipped` : ''}`); loadFavourites().catch(() => {}); } catch (e) { toast(e.message, 'error'); } };
        $$('[data-tretry]', el).forEach((b) => b.onclick = () => render());
        if (pick && lostFocus()) { const to = pick(); if (to && !to.disabled) { if (to.matches(UNTAGGED)) keyable(to); to.focus({ preventScroll: true }); } }
      };
      const drawPls = () => {
        const el = $('#tidalpls', box); if (!el || !box.isConnected) return;
        const pick = snapSrcFocus(el, ['data-tpl', 'data-tretry']);
        el.innerHTML = plsHtml(view.pls);
        $$('[data-tpl]', el).forEach((b) => b.onclick = async () => {
          const pid = b.dataset.tpl;
          const keep = await importPlaylist(b, 'tidal', pid);
          if (askingImport) return; // (another playlist's Import took over: its button keeps showing its progress, and draws this list when it ends)
          drawPls();
          if (keep && box.isConnected && el.isConnected && lostFocus()) {
            const nb = $$('[data-tpl]', el).find((x) => x.dataset.tpl === pid);
            if (nb && !nb.disabled) nb.focus({ preventScroll: true });
          }
        });
        $$('[data-tretry]', el).forEach((b) => b.onclick = () => render());
        if (pick && lostFocus()) { const to = pick(); if (to && !to.disabled) { if (to.matches(UNTAGGED)) keyable(to); to.focus({ preventScroll: true }); } }
      };
      const settled = () => { drawTop(); if (view.fresh.col && view.fresh.pls && !view.colErr && !view.plsErr) { try { localStorage.setItem(memo, JSON.stringify({ at: Date.now(), col: view.col, pls: view.pls })); } catch { /* no storage */ } } };
      drawCol(); drawPls(); drawTop();
      setTimeout(() => { if (!(view.fresh.col && view.fresh.pls)) { view.slow = true; drawTop(); } }, 2000);
      api('GET', '/sources/tidal/collection').then((col) => { view.col = { albums: col.albums.slice(0, 20), tracks: col.tracks.slice(0, 50), nAlbums: col.albums.length, nTracks: col.tracks.length }; view.fresh.col = true; drawCol(); settled(); })
        .catch((e) => { view.colErr = e.message; view.fresh.col = true; drawCol(); settled(); });
      api('GET', '/sources/tidal/playlists').then((pls) => { view.pls = pls; view.fresh.pls = true; drawPls(); settled(); })
        .catch((e) => { view.plsErr = e.message; view.fresh.pls = true; drawPls(); settled(); });
    }
  };
  let srcRetryHold = null;
  // The service open in Music services: in the address too, so Back, Reload and a copied link open it again.
  // Another one opened: its sign-in starts at its usual way, not at one picked earlier (Change)
  const svcPick = (id) => {
    if (id && id !== state.lastSvc) { Object.values(state.signin || {}).forEach((m) => { m.way = null; m.change = false; }); state.lastSvc = id; }
    state.openSvc = id;
  };
  const svcOpened = (id) => {
    svcPick(id);
    if (state.view !== 'settings' || state.settingsTab !== 'services') return;
    const arg = id ? { tab: 'services', source: id } : 'services';
    if (id) state.askedSourceGen = navGen;
    if (JSON.stringify(state.viewArg ?? null) === JSON.stringify(arg)) return;
    state.viewArg = arg;
    try { history.replaceState({ ...(history.state || {}), arg }, '', pathFor('settings', arg)); } catch { /* sandboxed */ }
  };
  // Opening one service closes the one open before (what is still being read for it draws nothing)
  const wireSvcDetails = (host, draw) => {
    const all = $$('details[data-svc]', host);
    all.forEach((d) => d.addEventListener('toggle', () => {
      if (!d.isConnected) return; // (a list drawn anew since)
      if (d.open) {
        svcOpened(d.dataset.svc);
        all.forEach((o) => { if (o === d || !o.open) return; o.open = false; const ob = $('.svc-body', o); if (ob) { ob.fillNo = (ob.fillNo || 0) + 1; ob.dataset.drawn = ''; ob.innerHTML = ''; } });
        draw(d);
      } else if (state.openSvc === d.dataset.svc) svcOpened(null);
    }));
  };
  // Shared Podcasts hub (Library > Podcasts AND Settings > Music services > Podcasts).
  // Works identically in phone mode, for a node's owner, and for each listener.
  const mountPodcastsHub = async (box, opts = {}) => {
    if (!box || !box.isConnected) return;
    const callApi = opts.api || api;
    const phone = opts.phone ?? phoneMode();
    const isSettings = !!opts.isSettings;
    const mine = box.mountNo = (box.mountNo || 0) + 1;
    const alive = () => box.isConnected && box.mountNo === mine && (!opts.live || opts.live());
    const [subsRes, newsRes] = await Promise.allSettled([
      callApi('GET', '/podcasts/subscriptions'),
      callApi('GET', '/podcasts/new?limit=25'),
    ]);
    if (!alive()) return;
    if (subsRes.status === 'rejected') {
      const err = subsRes.reason;
      const turnedOff = err && (err.status === 404 || /turned off|not enabled/i.test(err.message || ''));
      box.innerHTML = turnedOff
        ? `<div class="notice" role="status">Podcasts are turned off${isSettings ? ' right now.' : '.'}${!isListener() && !isSettings ? ' Turn Podcasts back on in Settings › Music services.' : ''}</div>`
        : failedHtml(err, 'podretry');
      const retryBtn = $('[data-retry]', box);
      if (retryBtn) retryBtn.onclick = (ev) => busy(retryBtn, () => (alive() ? mountPodcastsHub(box, opts) : null), ev);
      return;
    }
    const subs = (subsRes.value && subsRes.value.subscriptions) || [];
    if (opts.onSubs) opts.onSubs(subs);
    const rawEps = (newsRes.status === 'fulfilled' && newsRes.value && (newsRes.value.episodes || newsRes.value.items)) || [];
    const eps = rawEps.filter((ep) => !ep.played);
    const newErr = newsRes.status === 'rejected' ? newsRes.reason : null;
    const thumb = (title, img) => `<span class="thumbwrap">${rowMono(title)}${img ? `<img class="thumb" src="${esc(imgSrc(img))}" alt="" loading="lazy" data-err="remove">` : ''}</span>`;
    const epItem = (ep) => {
      const showName = ep.feed_title || ep.show_title || '';
      return {
        uri: (phone && ep.id) ? 'podcasts:track:' + ep.id : (ep.url || (ep.id ? 'podcasts:track:' + ep.id : '')),
        title: ep.title,
        artist: showName,
        album: showName || 'Podcasts',
        duration_ms: ep.duration_ms || null,
        image: ep.image || null,
        ep_id: ep.id || null,
        resume_ms: ep.played ? 0 : (ep.position_ms || 0),
      };
    };
    const redraw = () => mountPodcastsHub(box, opts);
    const helpCopy = isSettings
      ? 'Paste any podcast RSS or Atom feed address.'
      : 'Paste any podcast RSS or Atom feed address, or search for shows.';
    const formHtml = `<form class="set-group" id="podaddform"><div class="set-rows"><div class="set-row set-block"><div class="set-label"><div class="set-name">Subscribe by RSS feed</div><p class="set-help">${helpCopy}</p></div><div class="set-body"><div class="toolbar"><input class="input" type="url" name="feed" id="podurl" placeholder="https://example.com/feed.xml" autocomplete="off" spellcheck="false" required aria-label="Podcast RSS feed address"><button class="btn primary" id="podaddbtn" type="submit">${icon('plus')} Subscribe</button>${subs.length ? '<button class="btn" id="podrefbtn" type="button">Refresh</button>' : ''}${!isSettings ? `<button class="btn" id="podfindbtn" type="button">${icon('search')} Find podcasts</button>` : ''}</div></div></div></div></form>`;
    const subsHtml = `<section class="section" id="podsubs"><div class="section-head"><h3>Subscribed shows${subs.length ? `<span class="count">${esc(fmtCount(subs.length))}</span>` : ''}</h3></div>${subs.length ? `<div class="list">${subs.map((f) => { const n = f.episodes ?? f.episode_count ?? 0; const u = f.unplayed ?? f.unplayed_count ?? 0; return `<div class="list-row clickable" data-pod-feed="${esc(f.id)}" tabindex="0" role="button" aria-label="${esc(f.title)}">${thumb(f.title, f.image)}<div class="grow"><div class="name">${esc(f.title)}</div><div class="sub">${esc([f.author, countOf(n, 'episodes'), u ? `${u} unplayed` : ''].filter(Boolean).join(' · '))}</div></div><button type="button" class="btn ghost sm" data-podunsub="${esc(f.id)}" aria-label="Unsubscribe ${esc(f.title)}">Unsubscribe</button>${icon('chevron', 'ic right')}</div>`; }).join('')}</div>` : emptyState('radio', 'No podcasts yet', 'Paste an RSS feed address below, or search Podcasts to subscribe.')}</section>`;
    const newBody = newErr
      ? failedHtml(newErr, 'podnewretry')
      : eps.length
        ? `<div class="list">${eps.map((ep, i) => {
          const showName = ep.feed_title || ep.show_title || '';
          const pub = typeof ep.published === 'number' ? new Date(ep.published * 1000).toLocaleDateString() : '';
          const canResume = ep.position_ms > 5000 && !ep.played;
          const timeText = canResume
            ? (ep.duration_ms ? `${fmt(ep.position_ms)} of ${fmt(ep.duration_ms)}` : `at ${fmt(ep.position_ms)}`)
            : (ep.duration_ms ? fmt(ep.duration_ms) : '');
          const meta = [showName, pub, timeText].filter(Boolean).join(' · ');
          const badge = ep.played ? ' <span class="pill ok">Played</span>' : '';
          const playTitle = canResume ? `Resume from ${fmt(ep.position_ms)}` : 'Play';
          const playLabel = canResume ? `Resume ${ep.title} at ${fmt(ep.position_ms)}` : `Play ${ep.title}`;
          return `<div class="list-row clickable" data-podeprow="${i}" tabindex="0" role="button">${thumb(showName || ep.title, ep.image)}<div class="grow"><div class="name pod-title"><span class="pod-epname">${esc(ep.title)}</span>${badge}</div><div class="sub">${esc(meta)}</div></div><button type="button" class="icon-btn" data-pod-play="${i}" title="${esc(playTitle)}" aria-label="${esc(playLabel)}">${icon('play')}</button><button type="button" class="icon-btn ${ep.played ? 'on' : ''}" data-pod-mark="${i}" title="${ep.played ? 'Mark unplayed' : 'Mark played'}" aria-label="${esc((ep.played ? 'Mark unplayed: ' : 'Mark played: ') + ep.title)}">${icon('check')}</button><button type="button" class="icon-btn" aria-haspopup="menu" aria-expanded="false" data-podmore="${i}" title="More" aria-label="More options for ${esc(ep.title)}">${icon('more')}</button></div>`;
        }).join('')}</div>`
        : '<p class="muted small">No unplayed episodes across your subscriptions yet. Refresh checks your feeds for new episodes.</p>';
    const newHtml = (subs.length || eps.length || newErr)
      ? `<section class="section" id="podnew"><div class="section-head"><h3>New episodes${eps.length ? `<span class="count">${esc(fmtCount(eps.length))}</span>` : ''}</h3></div>${newBody}</section>`
      : '';
    const again = box.childElementCount > 0 && !$('.skeleton', box) && !!$('#podaddform, #podretry, .notice', box);
    const place = again ? keepPlace() : null;
    box.innerHTML = subsHtml + newHtml + formHtml;
    const addForm = $('#podaddform', box);
    const urlInput = $('#podurl', box);
    const addBtn = $('#podaddbtn', box);
    if (addForm && urlInput) {
      addForm.onsubmit = async (ev) => {
        ev.preventDefault();
        const feed = urlInput.value.trim();
        if (!feed) { toast('Enter a podcast feed address', 'error'); urlInput.focus(); return; }
        await busy(addBtn, async () => {
          const sub = await callApi('POST', '/podcasts/subscriptions', { feed });
          homeCache.clear();
          toast('Subscribed' + (sub && sub.title ? ` to ${sub.title}` : ''));
          if (alive()) await redraw();
        }, ev);
      };
    }
    const refBtn = $('#podrefbtn', box);
    if (refBtn) {
      refBtn.onclick = (ev) => busy(refBtn, async () => {
        const r = await callApi('POST', '/podcasts/refresh');
        homeCache.clear();
        toast(r && typeof r.added === 'number' ? (r.added ? countOf(r.added, 'new episodes') : 'Feeds are up to date') : 'Podcasts refreshed');
        if (alive()) await redraw();
      }, ev);
    }
    const findBtn = $('#podfindbtn', box);
    if (findBtn) {
      findBtn.onclick = () => {
        state.searchScope = 'podcasts';
        search.placeholder = 'Search Podcasts…';
        setView('search', { in: 'podcasts' });
      };
    }
    const newRetry = $('#podnewretry', box);
    if (newRetry) newRetry.onclick = (ev) => busy(newRetry, () => (alive() ? mountPodcastsHub(box, opts) : null), ev);
    $$('[data-pod-feed]', box).forEach((r) => {
      const openShow = () => setView('podcast', { id: r.dataset.podFeed });
      r.onclick = (ev) => { if (!ev.target.closest('button, a')) openShow(); };
      r.onkeydown = (ev) => { if ((ev.key === 'Enter' || ev.key === ' ') && !ev.target.closest('button, a')) { ev.preventDefault(); openShow(); } };
    });
    $$('[data-podunsub]', box).forEach((b) => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        return busy(b, async () => {
          await callApi('DELETE', `/podcasts/subscriptions/${encodeURIComponent(b.dataset.podunsub)}`);
          homeCache.clear();
          toast('Unsubscribed');
          if (alive()) await redraw();
        }, ev);
      };
    });
    $$('[data-pod-play]', box).forEach((b) => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        const ep = eps[Number(b.dataset.podPlay)];
        if (ep) playSourceItems([epItem(ep)], true, 'end', { shuffle: false });
      };
    });
    $$('[data-podeprow]', box).forEach((r) => {
      const playRow = () => {
        const ep = eps[Number(r.dataset.podeprow)];
        if (ep) playSourceItems([epItem(ep)], true, 'end', { shuffle: false });
      };
      r.onclick = (ev) => { if (!ev.target.closest('button, a')) playRow(); };
      r.onkeydown = (ev) => { if ((ev.key === 'Enter' || ev.key === ' ') && !ev.target.closest('button, a')) { ev.preventDefault(); playRow(); } };
    });
    const togglePlayed = async (ep, btn, ev) => {
      if (!ep || !ep.id) return;
      const run = async () => {
        await callApi('PUT', `/podcasts/progress/${encodeURIComponent(ep.id)}`, {
          position_ms: ep.played ? 0 : (ep.duration_ms || ep.position_ms || 0),
          played: !ep.played,
          ...nextPodMeta(),
        });
        homeCache.clear();
        if (alive()) await redraw();
      };
      if (btn) return busy(btn, run, ev);
      try { await run(); } catch (err) { toast(err.message, 'error'); }
    };
    $$('[data-pod-mark]', box).forEach((b) => {
      b.onclick = (ev) => { ev.stopPropagation(); return togglePlayed(eps[Number(b.dataset.podMark)], b, ev); };
    });
    $$('[data-podmore]', box).forEach((b) => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        const ep = eps[Number(b.dataset.podMore ?? b.dataset.podmore)];
        if (!ep) return;
        const q = epItem(ep);
        const dlRef = phone ? svcRefOf(q.uri) : null;
        showMenu(b, [
          { title: ep.title },
          { label: ep.position_ms > 5000 && !ep.played ? 'Resume' : 'Play', icon: 'play', run: () => playSourceItems([q], true, 'end', { shuffle: false }) },
          ...(ep.position_ms > 5000 && !ep.played ? [{ label: 'Play from start', icon: 'play', run: () => playSourceItems([{ ...q, resume_ms: 0 }], true, 'end', { shuffle: false }) }] : []),
          { label: 'Play next', icon: 'playnext', run: () => playSourceItems([q], false, 'next') },
          { label: 'Add to queue', icon: 'plus', run: () => playSourceItems([q], false, 'end') },
          ...(ep.feed_id ? [{ label: 'Open show page', icon: 'radio', run: () => setView('podcast', { id: ep.feed_id }) }] : []),
          { label: ep.played ? 'Mark unplayed' : 'Mark played', icon: 'check', run: () => togglePlayed(ep) },
          ...(dlRef ? svcDlItems(dlRef, ep.title) : []),
        ]);
      };
    });
    if (place) place();
  };

  // Drawn again in place (a switch, a sign-in, a scan's end), the list on screen stays until the new one
  // is read, the open service with it, then the scroll and the focus are put back (keepPlace).
  // `onDrawn`: the list asked for by an address is on screen (until then a redraw still opens it)
  const mountMusicServices = async (host, opts = {}) => {
    const { api, listener = false, phoneOnly = false, apps = null, openAdv = false, askedAdv = false, jumpApps = false, onSetTab = null, onDrawn = null, sameSettings = state.drawnPage === 'settings' } = opts;
    let { askedSource = null } = opts;
    if (!host || !host.isConnected) return;
    const mine = host.mountNo = (host.mountNo || 0) + 1; const live = () => host.isConnected && host.mountNo === mine;
    if (state.askedSourceGen === navGen) askedSource = null; // (done by an earlier draw of this visit: what was opened since stays)
    if (askedSource) svcPick(askedSource);
    else if (!sameSettings) state.openSvc = null;
    const again = () => sameSettings && !!$('details', host);
    // An address that asks for a service not listed here: the plain list, in the address too
    const dropAsked = () => {
      askedSource = null; state.openSvc = null;
      if (state.view !== 'settings' || state.settingsTab !== 'services') return;
      state.viewArg = openAdv ? { tab: 'services', adv: true, ...(jumpApps ? { jump: 'apps' } : {}) } : 'services';
      try { history.replaceState({ ...(history.state || {}), arg: state.viewArg }, '', pathFor('settings', state.viewArg)); } catch { /* sandboxed */ }
    };
    const help = (h) => (h ? `<p class="set-help">${h}</p>` : '');
    const row = (label, h, ctl, cls = '') => `<div class="set-row ${cls}"><div class="set-label"><div class="set-name">${label}</div>${help(h)}</div>${ctl ? `<div class="set-ctl">${ctl}</div>` : ''}</div>`;
    const block = (label, h, body) => `<div class="set-row set-block">${label || h ? `<div class="set-label">${label ? `<div class="set-name">${label}</div>` : ''}${help(h)}</div>` : ''}<div class="set-body">${body}</div></div>`;
    const group = (title, body) => `<div class="set-group">${title ? `<h3 class="set-h">${title}</h3>` : ''}<div class="set-rows">${body}</div></div>`;
    const mark = (x) => `<span class="src-mark" style="background:hsl(${hue(x.id || x.source || '')} 45% 34%)" aria-hidden="true">${esc((x.name || x.id || '').slice(0, 1).toUpperCase())}</span>`;
    if (listener) {
      const [ms, svcs] = await Promise.all([api('GET', '/me/sources').catch(() => null), api('GET', '/me/services').catch(() => null)]);
      if (!live()) return;
      if (askedSource && svcs && !svcs.some((v) => v.source === askedSource)) dropAsked();
      const srcNote = !ms ? '' : ms.plays_with === 'node' ? 'TIDAL, Qobuz and Spotify play through this node’s sign-ins.' : 'TIDAL, Qobuz and Spotify play with your own sign-ins.';
      const srcCtl = ms && ms.may_choose ? `<div class="chips" role="radiogroup" aria-label="Whose sign-ins">${[['node', 'This node’s'], ['own', 'My own']].map(([v, l]) => `<button class="chip scope ${ms.use === v ? 'on' : ''}" role="radio" aria-checked="${ms.use === v}" data-mysrc="${v}">${l}</button>`).join('')}</div>` : '';
      const policy = ms ? group('', row('Whose sign-ins', srcNote + (ms.may_choose ? ' You choose; your own sign-ins stay kept either way.' : ''), srcCtl)) : '';
      const list = svcs ? svcs.map((v) => `<details class="set-row svc-own" id="src-${esc(v.source)}" data-svc="${esc(v.source)}" ${state.openSvc === v.source ? 'open' : ''}><summary class="set-label"><span class="set-name">${esc(v.name)}</span><span class="set-help">${v.connected ? `Signed in${v.user ? ' as ' + esc(v.user) : ''}.` : v.available ? 'Not signed in. Sign in with your own account to play from it here.' : esc(v.reason || 'Not set up on this node yet.')}</span></summary><div class="svc-body"></div></details>`).join('') : row('Music services', 'The node can’t say right now.', '');
      const place = again() ? keepPlace() : null;
      host.innerHTML = policy + group('My streaming accounts', list);
      let saving = false; // (one choice at a time: the slower of two would win)
      $$('[data-mysrc]', host).forEach((b) => b.onclick = async () => { if (saving) return; saving = true; try { await api('PUT', '/me/sources', { use: b.dataset.mysrc }); toast(b.dataset.mysrc === 'own' ? 'You play with your own sign-ins' : 'You play through this node’s sign-ins'); render(); } catch (e) { toast(e.message, 'error'); } finally { saving = false; } });
      const drawSvc = (d) => {
        const body = $('.svc-body', d); if (!body || body.dataset.drawn) return; body.dataset.drawn = '1';
        // (a box of its own per opening: a read for an earlier one finds its box gone and draws nothing)
        const el = document.createElement('div'); body.replaceChildren(el);
        const src = d.dataset.svc;
        if (src === 'qobuz') qobuzSetup(el); else if (src === 'tidal') signinChooser(tidalSigninCfg(el)); else if (src === 'spotify') signinChooser(spotifySigninCfg(el));
      };
      $$('details[data-svc][open]', host).forEach(drawSvc);
      wireSvcDetails(host, drawSvc);
      if (place) place();
      if (onDrawn) onDrawn(!!svcs);
      if (askedSource) { const t = $(`details[data-svc="${CSS.escape(askedSource)}"]`, host); if (t) t.scrollIntoView({ block: 'start', behavior: 'instant' }); }
      return;
    }
    let listFailed = null;
    // (kept for the rest of the app only when no switch or sign-in was saved since it was asked for: a slow
    // answer from before that would show the old state there)
    try {
      // (nothing kept yet: asked until an answer is as new as the last switch, never "none listed")
      for (let k = 0; live() && (k < 3 || !state.sources); k++) { if (await loadSources()) break; }
    } catch (e) { listFailed = e; }
    if (!live()) return;
    const srcs = state.sources || [];
    const rk = await loadSvcRank().catch(() => null);
    if (!live()) return;
    const listNote = listFailed && !srcs.length ? failedHtml({ message: `Couldn’t read the services: ${listFailed.message}` }) : '';
    // (drawn again in place each service stays where it is, also one just switched off or signed in to: it
    // would go from under the finger to another part of the list. Opened anew, the list is in order again)
    const was = again() ? $$('details[data-svc]', host).map((d) => d.dataset.svc) : []; const at = (x) => { const i = was.indexOf(x.id); return i < 0 ? was.length : i; };
    const ordered = [...rankSvc(srcs.filter((x) => x.enabled !== false), (x) => x.id, rk || undefined), ...srcs.filter((x) => x.enabled === false)].sort((x, y) => at(x) - at(y));
    if (!listFailed && askedSource && !ordered.some((x) => x.id === askedSource)) dropAsked();
    const svcRow = (x) => {
      const st = srcState(x);
      const sub = x.sign_in || x.description || '';
      const badge = phoneOnly
        ? (x.enabled === false
            ? '<span class="pill">Off</span>'
            : srcHealthy(x)
              ? `<span class="pill ok">${(x.id === 'tidal' || x.id === 'qobuz' || x.id === 'jellyfin') ? 'Signed in' : (x.id === 'subsonic' || x.id === 'plex') ? 'Connected' : 'Ready'}</span>`
              : '')
        : `<span class="pill ${x.enabled ? (st.cls === 'ok' ? 'ok' : st.cls === 'bad' ? 'bad' : '') : ''}">${esc(x.enabled ? st.label : 'Off')}</span>`;
      return `<details class="set-row svc-own ${x.enabled === false ? 'off' : ''}" data-svc="${esc(x.id)}" id="src-${esc(x.id)}" ${state.openSvc === x.id ? 'open' : ''}><summary class="set-label"><div class="toolbar">${mark(x)}<span class="set-name">${esc(x.name)}</span>${badge}</div>${sub ? `<span class="set-help">${esc(sub)}</span>` : ''}</summary><div class="svc-body"></div></details>`;
    };
    const NO_OWN_APP = new Set(['qobuz', 'tidal-full']);
    const ownAppForm = (a) => !!a.set && !NO_OWN_APP.has(a.id);
    const appShown = (a) => a.configured || !!a.page || ownAppForm(a);
    const appFrom = (a) => a.from === 'settings' ? 'Your own app' : a.from === 'builtin' ? 'Built in' : a.from === 'config' ? 'Your own app, set in node.toml' : a.from ? 'Set' : '';
    const appAdvanced = (a) => !ownAppForm(a) ? '' : `<details class="small app-adv"><summary>Use your own app</summary><form class="toolbar" data-appform="${esc(a.id)}">${(a.fields || []).map((f) => `<label class="sr-only" for="app-${esc(a.id)}-${esc(f.name)}">${esc(a.name)} ${esc(f.label)}</label><input id="app-${esc(a.id)}-${esc(f.name)}" name="${esc(f.name)}" class="input" type="${f.secret ? 'password' : 'text'}" autocomplete="off" spellcheck="false" placeholder="${esc(f.label)}${f.optional ? ' (if your app has one)' : ''}" ${f.optional ? '' : 'required'}>`).join('')}<button class="btn primary">Save</button></form>${(a.redirects || []).length ? `<p class="muted small">Your app lists ${a.redirects.length > 1 ? 'one of these redirect addresses (the second only with a secret)' : 'this redirect address'}:</p><ul class="app-redirects">${a.redirects.map((r) => `<li><code class="path">${esc(r)}</code></li>`).join('')}</ul>` : ''}${webUrl(a.get_one) ? `<p class="muted small"><a href="${esc(webUrl(a.get_one))}" target="_blank" rel="noopener">${icon('external')} Where to make one</a></p>` : ''}</details>`;
    const appGo = (a) => a.page === 'library:node' ? ' <button class="btn ghost" data-applib="node" data-view-go="library" data-view-arg="node">Open Node library</button>' : '';
    const appRow = (a) => `<div class="set-row"><div class="set-label"><div class="set-name">${esc(a.name)}</div>${help([appFrom(a), a.note ? esc(a.note) : ''].filter(Boolean).join(' · '))}${a.limits ? (() => { const [x, y] = splitNote(a.limits); return help(esc(x)) + (y ? `<details class="small morenote"><summary>More</summary><p class="set-help">${esc(y)}</p></details>` : ''); })() : ''}${appAdvanced(a)}</div><div class="set-ctl">${a.configured ? `<span class="pill ok">${a.from === 'builtin' ? 'Built in' : 'Set'}</span>` : '<span class="pill">Not set up</span>'}${a.from === 'settings' && a.set && (a.fields || []).length ? ` <button class="btn ghost sm" data-appreset="${esc(a.id)}">${a.builtin ? 'Use built-in' : 'Remove'}</button>` : ''}${appGo(a)}</div></div>`;
    const oldAdv = again() ? $('details.set-adv[data-adv="services"]', host) : null;
    const advWanted = (askedAdv && state.askedAdvGen !== navGen) || (openAdv && !askedAdv);
    const advOpen = advWanted || !!(oldAdv && oldAdv.open);
    const advHtml = phoneOnly || listener ? '' : `<details class="set-adv" id="svcadv" data-adv="services" ${advOpen ? 'open' : ''}><summary>Advanced</summary>`
      + group('Service apps', row('Whose music services listeners play with', 'This node’s TIDAL, Qobuz and Spotify sign-ins or their own.', '<button class="btn ghost" data-settab="node">Open This node</button>')
        + (apps && apps.length ? apps.filter(appShown).map(appRow).join('') : block('', 'No list from this node.', '')))
      + group('Your music files', row('Node library', 'Music folders, scans and matches.', '<button class="btn ghost" data-view-go="library" data-view-arg="node">Open Node library</button>'))
      + '</details>';
    const kept = again() ? $('details[data-svc][open]', host) : null; const keptBody = kept && $('.svc-body', kept);
    const place = again() ? keepPlace() : null;
    host.innerHTML = listNote + (ordered.length ? `<div class="set-group"><div class="set-rows" id="svc-list">${ordered.map(svcRow).join('')}</div></div>` : listNote ? '' : '<p class="muted small">No music services listed.</p>') + advHtml;
    const fr = $('[data-failed] [data-retry]', host); if (fr) fr.onclick = (ev) => busy(fr, () => retryPage(() => mountMusicServices(host, { ...opts, askedSource }), null, fr.closest('[data-failed]') || fr), ev);
    const openPromises = new Map();
    const openDetail = (d) => {
      const id = d.dataset.svc;
      const cur = srcs.find((x) => x.id === id);
      const body = $('.svc-body', d);
      if (!cur || !body || body.dataset.drawn) return;
      body.dataset.drawn = '1';
      openPromises.set(d, fillServiceDetails(body, cur, api).catch((e) => { body.dataset.drawn = ''; throw e; }));
    };
    // (still open: what it showed stays until it is read again)
    const stay = keptBody ? $(`details[data-svc="${CSS.escape(kept.dataset.svc)}"][open]`, host) : null;
    if (stay) { keptBody.dataset.drawn = ''; $('.svc-body', stay).replaceWith(keptBody); }
    if (place) place(); // (before the service is read: a read that needs no answer draws, and keeps the place, at once)
    $$('details[data-svc][open]', host).forEach(openDetail);
    wireSvcDetails(host, openDetail);
    const shouldJumpApps = jumpApps && state.argJumpGen !== navGen && !phoneOnly && !listener;
    if (onDrawn) onDrawn(!listFailed);
    if (askedSource) {
      const target = $(`details[data-svc="${CSS.escape(askedSource)}"]`, host);
      if (target) {
        // (again once its details are in, unless they scrolled on meanwhile)
        let at = null;
        const snap = () => { if (!target.isConnected || !target.open || (at !== null && Math.abs(main.scrollTop - at) > 4)) return; target.scrollIntoView({ block: 'start', behavior: 'instant' }); at = main.scrollTop; };
        snap();
        const p = openPromises.get(target);
        if (p) p.then(snap, () => {});
      }
    } else if (shouldJumpApps) {
      const adv = $('details.set-adv[data-adv="services"]', host);
      if (adv) adv.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
    const appSend = async (a, body, msg) => { const [method, path] = a.set.split(' '); await api(method, path.replace(/^\/v1/, ''), body); toast(msg); render(); };
    $$('[data-appform]', host).forEach((f) => { f.onsubmit = async (e) => { e.preventDefault(); const a = (apps || []).find((x) => x.id === f.dataset.appform); if (!a) return; const body = {}; for (const fl of a.fields || []) { const v = (f.elements[fl.name] && f.elements[fl.name].value || '').trim(); if (v || !fl.optional) body[fl.name] = v; } const b = f.querySelector('button'); b.disabled = true; try { await appSend(a, body, `${a.name}: your own app is in use`); } catch (err) { b.disabled = false; toast(err.message, 'error'); } }; });
    $$('[data-appreset]', host).forEach((b) => { b.onclick = async () => { const a = (apps || []).find((x) => x.id === b.dataset.appreset); if (!a) return; b.disabled = true; try { await appSend(a, { [a.fields[0].name]: '' }, a.builtin ? `${a.name}: the built-in app is in use` : `${a.name}: your app is removed`); } catch (err) { b.disabled = false; toast(err.message, 'error'); } }; });
    $$('[data-view-go]', host).forEach((b) => b.onclick = () => setView(b.dataset.viewGo, b.dataset.viewArg || null));
    if (onSetTab) $$('[data-settab]', host).forEach((b) => b.onclick = () => onSetTab(b.dataset.settab));
  };
  const renderPage = async (api) => {
    const ownDrawing = lastDrawing; // (this draw's own, render above: a stale Settings draw ends when the newer one is drawn)
    // The search box is a combobox over the results page only
    if (state.view !== 'search') { search.setAttribute('aria-expanded', 'false'); search.removeAttribute('aria-controls'); search.removeAttribute('aria-activedescendant'); $('#sprog').hidden = true; }
    recentSync(); // (the box emptied on Search: back on the page it was opened from, Recent is under it)
    const v = state.view;
    // The dashboard is a full screen of its own (a TV or tablet): no sidebar, bars or player
    document.body.classList.toggle('kiosk', v === 'dashboard');
    // (another page ends Select; this page drawn again keeps it where its list does, enableSelect)
    if (!selOn() || selNow.page !== selPage()) endSelect();
    if (v !== 'library' || state.viewArg !== 'node') { acidKept = null; idRunning = false; clearTimeout(idTimer); }
    const trackSelectItems = (ts) => ts.map((t) => ({ ...t, track_id: t.track_id ?? t.id, artist: artists(t), album: t.album && t.album.title }));
    // Deduplicate post/collection tags case-insensitively while preserving a non-lowercase fallback
    // when no lowercase variant exists; navigation always uses the normalized lowercase key.
    const dedupePostTags = (list) => {
      const byKey = new Map();
      for (const t of (list || [])) {
        const lbl = String((t && t.label) || '').trim().replace(/^#+/, '');
        const key = cleanTag(lbl);
        if (!key) continue;
        const cur = byKey.get(key);
        if (!cur || (cur.text !== key && lbl === key)) byKey.set(key, { key, text: lbl });
      }
      return [...byKey.values()];
    };
    const lists = {}; let listMine = 0; // (Albums, Artists: this draw's number, pageGen)
    let drawStale = null; // (a playlist: this draw is no longer the latest, plGen)
    try {
      switch (v) {
