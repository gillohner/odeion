  // ---- Log in / Log out (TASK-login-ux) -------------------------------------
  // Signed out, the page is one Log in screen instead of the app: Pubky Ring for the owner and
  // listeners alike (the node tells them apart), the node's API token as the small alternative.
  // Phones and tablets get "Open in Pubky Ring" first, desktops the QR code. The node's answer
  // names who approved when it refuses, so a wrong identity is said plainly. Under Ring, "Log in
  // with Pubky Passport" (owner, 2026-12-14): Passport approves the same request in a browser
  // (Google sign-in, no app) and posts its approval to the relay the node waits on, so the page
  // waits for the node's answer as for Ring.
  const LOGIN_WHY = { ended: 'Your session ended. Log in again.', out: 'You logged out.' };
  // This browser's own state that belongs to the account, not the device (theme and layout stay)
  const ACCOUNT_KEYS = ['pm.token', 'pm.zone', 'pm.zoneName', 'pm.zoneGroup', 'pm.zoneGone', 'pm.alongHome', 'pm.zonePicked', 'pm.browserQueue', 'pm.browserAt', 'pm.setupHidden', 'pm.bar', 'pm.pendingLogin', 'pm.tagPublicNoticeSeen', 'pm.repeat', 'pm.shuffle', 'pm.homeCounts'];
  // Short-lived pending Ring sign-in id in this origin's localStorage so a new tab opened by Ring
  // polls the same sign-in instead of starting another (never put in the address). Kept only once
  // Ring was opened from here: a page loaded again before that shows every way to log in.
  const PENDING_KEY = 'pm.pendingLogin';
  const PENDING_TTL_MS = 10 * 60 * 1000;
  const readPending = () => {
    try {
      const v = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
      if (v && typeof v.id === 'string' && v.id && typeof v.at === 'number' && Date.now() - v.at < PENDING_TTL_MS && v.at <= Date.now() + 60000) return v.id;
      if (v) localStorage.removeItem(PENDING_KEY);
    } catch { /* no storage */ }
    return null;
  };
  const writePending = (id) => { try { if (id) localStorage.setItem(PENDING_KEY, JSON.stringify({ id, at: Date.now() })); } catch { /* no storage */ } };
  const clearPending = (id) => {
    try {
      if (!id) { localStorage.removeItem(PENDING_KEY); return; }
      const v = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
      if (v && v.id === id) localStorage.removeItem(PENDING_KEY);
    } catch { /* no storage */ }
  };
  // Back from Ring in a new tab after a cancel or an error (ringOpenUrl): nothing is waiting any
  // more, so this page starts anew. The mark goes from the address before the app reads it
  const ringGaveUp = () => {
    if (!location.hash.startsWith(RING_GAVE_UP)) return;
    history.replaceState(history.state, '', location.pathname + location.search);
    clearPending();
  };
  ringGaveUp();
  window.addEventListener('hashchange', ringGaveUp);
  // The auth middleware's answer to a missing or wrong token (lib.rs `auth`)
  const NODE_REFUSED = 'missing or wrong bearer token';
  // Set once the page forgot the account (log out, session ended): the page is about to reload,
  // and its last queue save must not write the old account's queue back
  let accountForgotten = false;
  const forgetAccount = () => {
    const who = recentWho(); const mine = state.token; state.token = ''; accountForgotten = true; stopJobs();
    state.aiStatusSeq = (state.aiStatusSeq || 0) + 1;
    state.aiStatus = null;
    if (state.aiUndoByZone) state.aiUndoByZone.clear();
    if (state.aiSessionsByZone) state.aiSessionsByZone.clear();
    state.aiTagUndo = null;
    state.aiReviewOfferSeq = (state.aiReviewOfferSeq || 0) + 1;
    if (state.aiReviewOfferCtrl) { try { state.aiReviewOfferCtrl.abort(); } catch {} state.aiReviewOfferCtrl = null; }
    state.aiReviewOfferReq = null;
    state.aiReviewOfferCache = null;
    state.aiReviewCache = null;
    state.aiLibraryResult = null;
    state.aiLibraryAutoRun = false;
    if (typeof syncAiControls === 'function') syncAiControls();
    if (window.PM_FEEDBACK) PM_FEEDBACK.reset(); // a draft or open report goes with the sign-in
    if (window.PM_USAGE) PM_USAGE.end(); // and anything usage insights still had (never sent after)
    try {
      if (who) localStorage.removeItem(RECENT_KEY + who); // (their searches, also when another tab is somebody else's)
      // Another tab may have logged in again meanwhile: its token stays
      if (localStorage.getItem('pm.token') !== mine) return;
      ACCOUNT_KEYS.forEach((k) => localStorage.removeItem(k));
      Object.keys(localStorage).filter((k) => k.startsWith('pm.up.') || k.startsWith('pm.srcmine.') || k.startsWith('pm.svclib.') || k.startsWith('pm.svchome.') || k.startsWith('pm.searches.') || k.startsWith('pm.eqOn.') || k.startsWith('pm.list.')).forEach((k) => localStorage.removeItem(k));
    } catch { /* no storage */ }
  };
  const ringFirst = () => matchMedia('(pointer: coarse)').matches || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  const loginFace = (f, cls = '') => (f && f.avatar && (/^data:image\//.test(f.avatar) || f.avatar === '/v1/auth/pubky/owner/avatar')
    ? `<img class="face ${cls}" src="${esc(f.avatar)}" alt="">`
    : `<span class="face mono ${cls}" style="background:hsl(${hue(f && f.id)} 35% 34%)">${esc(initials((f && f.name) || '?'))}</span>`);
  // One poll at a time: `timer` is a poll waiting to run, `asking` one under way
  // `renewal`: the owner logged out while the node needs new folders, with a code from the node
  // (good until a renewal), so this log in asks for them too, also after Try again or an expired
  // QR code. Only then: anyone scanning a plain QR code is asked to read, nothing more
  const lg = { flow: null, timer: null, asking: false, showQr: false, gen: 0, renewal: null, passport: null, passportAt: '', passportTs: 0, openedRing: false };
  const loginStop = () => { clearTimeout(lg.timer); lg.timer = null; lg.gen += 1; };
  // `<Passport's origin>/authorize#d=<the request, encoded once>`: the origin is the node's
  // (`passport`, its `[pubky] passport_base`), https only; no Passport without one
  const passportUrl = (f) => {
    let o; try { o = new URL(String((f && f.passport) || '')); } catch { return ''; }
    return o.protocol === 'https:' && f.url ? `${o.origin}/authorize#d=${encodeURIComponent(f.url)}` : '';
  };
  // From the click. In the browser a popup of its own for each request (a second press shows the
  // same one again; a press after a new request, which closed the old one, opens the new one),
  // opened as Passport asks: with this page as its opener, so the page can close it once logged
  // in. With no callbacks Passport sends this page nothing, and only the node's answer logs in.
  // The apps open another origin's address outside their window: the system browser on a
  // computer, a Custom Tab on Android (Chrome keeps Passport's identity there between log ins;
  // pm-desktop's open_external); the app stays on this page. A second press there within a few
  // seconds is the same press (it opens once).
  const openPassport = () => {
    const u = passportUrl(lg.flow); const out = $('#loginpassportout'); if (!u) return;
    if (out) out.textContent = '';
    if (appPlatform()) {
      if (lg.passportAt === u && Date.now() - lg.passportTs < 3000) return;
      lg.passportAt = u; lg.passportTs = Date.now(); window.open(u, '_blank'); return;
    }
    // (only the fragment differs between requests: the same window would not load the new one)
    if (lg.passport && (lg.passport.closed || lg.passportAt !== u)) closePassport();
    // (every page loaded in the window can read its name, Passport's and the pages it sends you to: so the name
    // never carries the request's id, with which anyone could collect the session from the node's poll)
    const w = lg.passport || window.open(u, `pm-passport-${lg.passportSeq = (lg.passportSeq || 0) + 1}-${Date.now().toString(36)}`, 'popup');
    if (!w) { if (out) out.textContent = 'Your browser blocked Passport’s window. Allow pop-ups for this page, or use Pubky Ring.'; return; }
    lg.passport = w; lg.passportAt = u;
    try { w.focus(); } catch { /* focus is up to the system */ }
  };
  // The request it shows ended (logged in, refused, a new one started): Passport's window goes
  const closePassport = () => { const w = lg.passport; lg.passport = null; lg.passportAt = ''; try { if (w && !w.closed) w.close(); } catch { /* best effort */ } };
  const drawLoginFlow = () => {
    const f = lg.flow; if (!f) return;
    const owner = f.owner_face || { id: f.owner, name: '' };
    $('#loginface').innerHTML = loginFace(owner);
    $('#loginh').textContent = f.node_name ? `Log in to ${f.node_name}` : 'Log in';
    const qr = f.qr_svg ? `<div class="loginqr" role="img" aria-label="QR code to scan with Pubky Ring">${f.qr_svg}</div>` : '';
    const open = (cls) => `<a class="btn ${cls}" id="loginring" href="${esc(ringOpenUrl(f.url))}">Open in Pubky Ring</a>`;
    const wait = '<p class="loginwait" id="loginwait"><span class="spin" aria-hidden="true"></span>Waiting for your approval… this page continues by itself.</p>';
    const renew = f.renews ? `<p class="muted small">${passportUrl(f) ? 'Pubky Ring or Pubky Passport' : 'Pubky Ring'} also asks you to approve the new folders this node needs.</p>` : '';
    const passport = (cls) => (passportUrl(f) ? `<div class="loginpassport"><button class="btn ${cls}" type="button" id="loginpassport" aria-describedby="loginpassporthint">Log in with Pubky Passport</button><p class="muted small" id="loginpassporthint">Sign in with Google, no app needed.</p><p class="warn-text small" id="loginpassportout" role="alert"></p></div>` : '');
    $('#loginbody').innerHTML = ringFirst()
      ? `${open('primary loginmain')}${lg.showQr ? qr : ''}<button class="btn ghost sm" type="button" id="loginqrbtn" aria-expanded="${lg.showQr}">${lg.showQr ? 'Hide QR code' : 'Show QR code'}</button>${passport('loginmain')}${wait}${renew}`
      : `${qr}<p class="muted">Scan with Pubky Ring on your phone.</p>${open('ghost sm')}${passport('')}${wait}${renew}`;
    const rb = $('#loginring'); if (rb) rb.onclick = () => { lg.openedRing = true; writePending(f.id); };
    const qb = $('#loginqrbtn'); if (qb) qb.onclick = () => { lg.showQr = !lg.showQr; drawLoginFlow(); };
    const pb = $('#loginpassport'); if (pb) pb.onclick = openPassport;
  };
  const drawPendingResume = () => {
    $('#loginbody').innerHTML = '<p class="loginwait" id="loginwait"><span class="spin" aria-hidden="true"></span>Waiting for your approval… this page continues by itself.</p>'
      + '<button class="btn ghost sm" type="button" id="loginstartover">Start over</button>';
    const so = $('#loginstartover');
    if (so) so.onclick = () => { const cur = lg.flow && lg.flow.id; loginStop(); clearPending(cur); lg.flow = null; loginStart(true); };
  };
  const adoptStoredToken = () => {
    let tok = '';
    try { tok = localStorage.getItem('pm.token') || ''; } catch { return false; }
    if (!tok) return false;
    loginStop(); clearPending(); lg.renewal = null; state.token = tok;
    Object.assign(state, readZoneState());
    hideLogin(); connect(); return true;
  };
  const drawRefused = (p) => {
    const owner = p.owner_face || (lg.flow && lg.flow.owner_face) || { name: 'its owner' };
    const them = p.approver || { id: p.user, name: (p.user || '').slice(0, 12) + '…' };
    // (where the approval can come from: Passport too when the node offers it)
    const apps = passportUrl(lg.flow) ? 'Pubky Ring or Pubky Passport' : 'Pubky Ring';
    const msg = p.reason === 'no_access'
      ? `${esc(them.name)} doesn’t have access to the music here. Ask ${esc(owner.name)} to give you access.`
      : `This node belongs to ${esc(owner.name)}. You approved as ${esc(them.name)}. Pick ${esc(owner.name)} in ${apps} and try again.`;
    $('#loginbody').innerHTML = `<div class="loginwho"><figure>${loginFace(owner)}<figcaption>${esc(owner.name)}<br><span class="muted small">this node’s owner</span></figcaption></figure><figure>${loginFace(them, 'wrong')}<figcaption>${esc(them.name)}<br><span class="muted small">you approved as</span></figcaption></figure></div>`
      + `<p class="loginmsg" id="loginrefused" role="alert">${msg}</p>`
      + (p.reason === 'no_access' ? '' : `<p class="muted small">To listen here as ${esc(them.name)}, ask ${esc(owner.name)} to give you access.</p>`)
      + '<button class="btn primary loginmain" type="button" id="loginagain">Try again</button>';
    $('#loginagain').onclick = () => { $('#loginwhy').hidden = true; loginStart(true); };
    $('#loginagain').focus();
  };
  const loginPoll = (gen, wait = 2000) => {
    lg.timer = setTimeout(async () => {
      lg.timer = null;
      if (gen !== lg.gen) return;
      if (adoptStoredToken()) return;
      let p; lg.asking = true;
      try { const r = await fetch(`/v1/auth/pubky/poll?id=${encodeURIComponent(lg.flow.id)}`); p = await r.json(); if (!r.ok) throw new Error(p.error || `HTTP ${r.status}`); } catch { lg.asking = false; if (gen === lg.gen) loginPoll(gen); return; } finally { lg.asking = false; }
      if (gen !== lg.gen) return;
      if (p.status === 'pending') return loginPoll(gen);
      if (p.status === 'ok' && p.token) {
        loginStop(); clearPending(lg.flow.id); lg.renewal = null; state.token = p.token; try { localStorage.setItem('pm.token', p.token); } catch { /* this tab keeps it */ }
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
        hideLogin(); connect(); return;
      }
      if (p.status === 'denied') { loginStop(); clearPending(lg.flow.id); closePassport(); drawRefused(p); return; }
      // Another tab may have just won the poll for this id and be writing pm.token.
      if (adoptStoredToken()) return;
      const endedId = lg.flow.id;
      await new Promise((r) => setTimeout(r, 350));
      if (gen !== lg.gen) return;
      if (adoptStoredToken()) return;
      const nextPending = readPending();
      if (nextPending && nextPending !== endedId) {
        lg.flow = { id: nextPending, pendingOnly: true };
        drawPendingResume();
        loginPoll(gen, 0);
        return;
      }
      clearPending(endedId);
      loginStart(true); // the sign-in expired (ten minutes): a fresh one, quietly
    }, wait);
  };
  const loginStart = async (fresh = false) => {
    loginStop(); closePassport(); const gen = lg.gen; lg.openedRing = false;
    if (adoptStoredToken()) return;
    if (lg.renewal || fresh) clearPending();
    const pendingId = !lg.renewal && !fresh ? readPending() : null;
    if (pendingId) {
      lg.flow = { id: pendingId, pendingOnly: true };
      drawPendingResume();
      loginPoll(gen, 0);
      return;
    }
    $('#loginbody').innerHTML = '<p class="loginwait"><span class="spin" aria-hidden="true"></span>Starting…</p>';
    try {
      const r = await fetch('/v1/auth/pubky/start', lg.renewal ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ renewal: lg.renewal }) } : { method: 'POST' }); const j = await r.json();
      if (gen !== lg.gen) return;
      if (r.status === 412) {
        $('#loginbody').innerHTML = '<p class="muted">Pubky Ring can’t log you in here right now: this node isn’t linked to a Pubky identity, or couldn’t reach it when it started. Use its API token below.</p>';
        $('#logintoken').open = true; return;
      }
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      lg.flow = j; drawLoginFlow(); loginPoll(gen);
    } catch (e) {
      if (gen !== lg.gen) return;
      $('#loginbody').innerHTML = `<p class="muted">Can’t start a log in: ${esc(e.message)}</p><button class="btn primary" type="button" id="loginretry">Try again</button>`;
      $('#loginretry').onclick = () => loginStart(true);
    }
  };
  // Back from Pubky Ring: ask at once instead of waiting for the next tick (phones pause timers)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (signedOut() && adoptStoredToken()) return;
    if (lg.flow && lg.timer && !lg.asking) { clearTimeout(lg.timer); loginPoll(lg.gen, 0); }
  });
  window.addEventListener('storage', (e) => { if (signedOut() && e.key === 'pm.token' && e.newValue) adoptStoredToken(); });
  // Return from Ring on Android via x-cancel / x-error: only re-show a wait this page opened.
  // (nothing waits in Ring any more, so the page loaded again doesn't say so either)
  for (const back of ['pmdesktop:ring-cancel', 'pmdesktop:ring-error']) window.addEventListener(back, () => { if (!signedOut() || !lg.flow || !lg.openedRing) return; lg.openedRing = false; clearPending(lg.flow.id); if (!lg.flow.pendingOnly) drawLoginFlow(); });
  const closeTransients = () => {
    for (const t of [...transients].reverse()) if (t && t.open()) t.close(true);
    for (const d of document.querySelectorAll('dialog[open]')) d.close();
    popTransient();
  };
  const showLogin = (why) => {
    if (signedOut()) return;
    if (typeof state.stopLink === 'function') state.stopLink(); else dropSocket();
    clearTimeout(link.retry); link.retry = null;
    document.body.classList.add('signedout');
    closeTransients();
    endSelect();
    stopJobs();
    $('#loginpage').hidden = false;
    const w = $('#loginwhy'); w.hidden = !LOGIN_WHY[why]; w.textContent = LOGIN_WHY[why] || '';
    $('#tok').value = ''; $('#tokerr').textContent = ''; $('#logintoken').open = false;
    try { lg.renewal = sessionStorage.getItem('pm.loginRenew'); sessionStorage.removeItem('pm.loginRenew'); } catch { /* a plain log in; Settings asks again */ }
    // The app behind is hidden: the screen's heading takes the focus, so it is announced
    $('#loginh').focus();
    loginStart();
  };
  const hideLogin = () => { loginStop(); closePassport(); document.body.classList.remove('signedout'); $('#loginpage').hidden = true; };
  // The node refused this browser's token (401): the session ended (or there was none). Start
  // over from a fresh page, so nothing of the old session lingers; it says why.
  const signedOut = () => document.body.classList.contains('signedout');
  const sessionEnded = async (sent = state.token) => {
    if (accountForgotten || sent !== state.token) return; // the page is going already; or an answer to an older token: this one may be fine
    if (!state.token) { let why; try { why = sessionStorage.getItem('pm.loginWhy'); sessionStorage.removeItem('pm.loginWhy'); } catch { /* no reason */ } showLogin(why); return; }
    closeTransients();
    forgetAccount();
    try { sessionStorage.setItem('pm.loginWhy', 'ended'); } catch { /* the screen just doesn't say why */ }
    if (popPending) await popPending;
    location.reload();
  };
  // Log out: the node ends this browser's session (an owner's or a listener's; a pasted API
  // token stays the node's), and the page forgets everything of the account, back to Log in.
  // Only once the node said so (or the session had already ended): else the session would go on
  // working while the page claims it is over, so it says why, still logged in, with Try again.
  // While the node needs new folders, the owner's next log in from here asks for them (only the
  // owner's page asks: anyone scanning a plain QR code is asked to read, nothing more).
  // A node that never answers would keep Log out busy for good: 15 s in all, of them at most 5
  // for the renewal code (then skipped); the session end that gets no answer asks Try again
  const LOGOUT_MS = 15000; const RENEWAL_MS = 5000;
  const timedFetch = async (url, opts, ms, abortBody = false) => {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), Math.max(0, ms));
    try {
      const r = await fetch(url, { ...opts, signal: c.signal });
      const body = await r.json().catch((e) => {
        if (abortBody && c.signal.aborted) throw (e && e.name === 'AbortError' ? e : new DOMException('Aborted', 'AbortError'));
        return null;
      });
      return { r, body };
    } finally { clearTimeout(t); }
  };
  // One Log out at a time: a second press while one waits (the account menu's again, or Settings'
  // while the menu's runs) joins it instead of asking the node a second time
  let loggingOut = null;
  const logOut = () => loggingOut || (loggingOut = logOutNow().finally(() => { loggingOut = null; }));
  // A Log out button drawn again while one runs (Settings' sign-ins list answering, the page drawn
  // again at a scan's end) is busy at once, as the one pressed was: its loader, and a press on it is
  // dropped (the node is asked once). A failure is said once, by the press that started it.
  const wireLogOut = (b) => { if (!b) return; b.onclick = logOut; if (loggingOut) busy(b, () => loggingOut.catch(() => {}), { type: 'redrawn' }); };
  const errText = (j) => (j && typeof j.error === 'string' ? j.error.trim() : '');
  const logOutNow = async () => {
    const until = Date.now() + LOGOUT_MS;
    // Asked while still logged in: the node gives a code only to the owner, and only when needed
    let renewal = null;
    if (state.token && !isListener()) {
      const a = await timedFetch('/v1/auth/pubky/renewal', { method: 'POST', headers: { authorization: 'Bearer ' + state.token } }, RENEWAL_MS).catch(() => null);
      renewal = (a && a.r.ok && a.body && a.body.renewal) || null;
    }
    if (state.token) {
      let why = '';
      try {
        const { r, body } = await timedFetch('/v1/me/token', { method: 'DELETE', headers: { authorization: 'Bearer ' + state.token } }, until - Date.now());
        if (!r.ok && r.status !== 401) why = errText(body) || `HTTP ${r.status}`;
      } catch { why = 'the node didn’t answer'; }
      if (why) {
        popTransient(); if (popPending) await popPending;
        // The page's own dialog, as every other question in the app (no browser box)
        // (the node's own reason may already be a sentence: one full stop, and none after its
        // own ?, ! or …)
        const said = String(why).replace(/[.\s]+$/, '') || 'The node refused';
        const end = /[?!…]$/.test(said) ? '' : '.';
        const inApp = !!(window.pmDesktop && tauriInvoke());
        const again = await choiceDialog({ title: 'Couldn’t log out', text: `${said[0].toUpperCase()}${said.slice(1)}${end} You are still logged in.`, choices: [{ label: 'Try again', value: true, primary: true }, ...(inApp ? [{ label: 'Leave this node', value: 'leave' }] : [])] });
        if (again === 'leave' && inApp) { tauriInvoke()('node_leave', { usePhone: false }).catch((e) => toast(String((e && e.message) || e || 'Couldn’t leave'), 'error')); return; }
        if (again) return logOutNow();
        return;
      }
    }
    try { if (renewal) sessionStorage.setItem('pm.loginRenew', renewal); } catch { /* a plain log in */ }
    forgetAccount();
    try { sessionStorage.setItem('pm.loginWhy', 'out'); } catch { /* no reason shown */ }
    // From a menu: its history entry goes first, or popping it later would cancel this navigation
    popTransient(); if (popPending) await popPending;
    location.replace('/');
  };
  // A pasted token is tried first: a wrong one is said here, not taken for an ended session
  onBusy($('#tokform'), 'submit', async (e) => {
    e.preventDefault();
    const out = $('#tokerr'); out.textContent = '';
    const t = $('#tok').value.trim();
    if (!t) { out.textContent = 'Paste the node’s API token.'; $('#tok').focus(); return; }
    let res;
    try { res = await timedFetch('/v1/me', { headers: { authorization: 'Bearer ' + t } }, LOGOUT_MS, true); }
    catch (err) {
      if (!signedOut()) return;
      out.textContent = err && err.name === 'AbortError' ? 'The node didn’t answer in time. Try again.' : 'Can’t reach the node. Try again.';
      return;
    }
    if (!signedOut()) return;
    const { r, body } = res;
    if (r.status === 401) { out.textContent = 'The node doesn’t take that token.'; if ($('#tok').value.trim() === t) $('#tok').select(); return; }
    if (!r.ok) { out.textContent = errText(body) || `The node answered HTTP ${r.status}. Try again.`; return; }
    if (!body || typeof body.role !== 'string') { out.textContent = 'That didn’t come from an Odeion node. Try again.'; return; }
    clearPending(); state.token = t; try { localStorage.setItem('pm.token', t); } catch { /* this tab keeps it */ }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    hideLogin(); connect();
  });

