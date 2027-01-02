// Drawn once the window has its size: a first frame laid out before it put the page at the top,
// then it jumped to the middle (owner's recording, 2026-11-06). The window's colour shows meanwhile.
// First in the file, so nothing below can keep the page hidden.
(function ready(n) { if (innerHeight > 200 || n > 30) document.body.classList.add('ready'); else requestAnimationFrame(() => ready(n + 1)); })(0);
// The connect page: reconnect to the remembered node or phone mode, or sign in with Pubky Ring /
// Pubky Passport, or connect to a node by address. Commands live in src/lib.rs.
(() => {
  'use strict';
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const $ = (id) => document.getElementById(id);
  // The saved node's message; a change of state is also said in the live region (the retry
  // countdown's seconds are not: a screen reader would read every one)
  const announce = (text) => { const l = $('saved-live'); if (l) l.textContent = text; };
  const say = (text) => { $('saved-msg').textContent = text; announce(text); };

  let ringUrl = '';
  let passportUrl = '';
  let passportAt = '';
  let passportTs = 0;
  let usedRingOpen = false;
  let usedPassport = false;
  let pendingAutoOpen = false;
  // Raised by Back and by every new sign-in: an answer that belongs to an older one is dropped
  let signing = 0;
  // Whether a sign-in the page still waits for runs: a `ring-url` on its way when it ended (Back,
  // Connect to another node) is dropped, or it would disable the buttons with nothing to end that
  let asking = false;

  const show = (id, on = true) => { $(id).hidden = !on; };
  const fail = (e) => { $('err').textContent = String(e); show('err'); $('err').scrollIntoView({ block: 'nearest' }); };
  const clearErr = () => show('err', false);

  const SECTIONS = ['saved', 'aside', 'node-down', 'no-node-desktop', 'record-err', 'others', 'connect'];
  function showOnly(id) {
    for (const s of SECTIONS) show(s, s === id);
  }

  function resetRingUi() {
    show('ring-out', false);
    show('ring-step', false);
    $('ring').disabled = false;
    $('passport').disabled = false;
    $('ring').textContent = 'Sign in with Pubky Ring';
    if ($('use-kept')) {
      $('use-kept').disabled = false;
      $('use-kept').textContent = 'Connect to my node';
    }
    if ($('back-phone')) $('back-phone').disabled = false;
    pendingAutoOpen = false;
    ringUrl = '';
    passportUrl = '';
  }

  function showKept(acct) {
    const kept = $('kept');
    if (!kept || $('connect').hidden) return;
    if (!acct || !acct.pubky || !acct.has_phone_session) {
      kept.hidden = true;
      $('ring').className = 'primary';
      return;
    }
    $('kept-msg').textContent = `Signed in as ${acct.short_key}. Your collections, bookmarks, tags and music services stay with you.`;
    show('back-phone', true);
    kept.hidden = false;
    $('ring').className = 'secondary';
  }

  let currentLeaveNode = null;
  function showLeaveNote(note) {
    const box = $('leave-note');
    if (!box) return;
    if (!note || (!note.node && !note.unreadable)) {
      currentLeaveNode = null;
      box.hidden = true;
      return;
    }
    currentLeaveNode = note;
    const unreadable = !!note.unreadable;
    const apiToken = !unreadable && !!note.api_token;
    $('leave-note-msg').textContent = unreadable
      ? 'A sign-out could not be read; its owner can check Settings › People on the node.'
      : apiToken
        ? `This device left ${note.node}, but the node’s own API token still works and has to be replaced on the node.`
        : `This device may still be signed in on ${note.node}; its owner can remove it in Settings › People.`;
    show('leave-retry', !unreadable && !apiToken);
    box.hidden = false;
  }

  function connectView() {
    clearErr();
    resetRingUi();
    showOnly('connect');
    show('kept', false);
    show('leave-note', false);
    $('ring').className = 'primary';
    invoke('leave_notice').then(showLeaveNote).catch(() => showLeaveNote(null));
    invoke('phone_account').then(showKept).catch(() => showKept(null));
    searchLan();
  }
  // Back to the start: a Try again that still runs ends (clear_sign_in) and isn't heard any more
  function backToStart() {
    signing++;
    asking = false;
    usedRingOpen = false;
    usedPassport = false;
    invoke('clear_sign_in').catch(() => {});
    connectView();
    $('ring').focus();
  }

  // Nodes on the LAN (mDNS and SSDP). A node without a token connects at once; one with a token
  // fills the address form and asks for it.
  let searching = false;
  async function searchLan() {
    if (searching) return;
    searching = true;
    show('lan-again', false);
    $('lan-status').textContent = 'Looking for nodes…';
    show('lan-status');
    let found = [];
    try { found = await invoke('discover_nodes'); } catch (e) { found = []; }
    searching = false;
    show('lan-again');
    const list = $('lan-list');
    list.textContent = '';
    if (!found.length) {
      $('lan-status').textContent = 'None found. The node must be on the same network, with its API listening beyond localhost (for example 0.0.0.0:7788).';
      return;
    }
    show('lan-status', false);
    for (const n of found) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      const name = document.createElement('span');
      name.textContent = n.name || n.url;
      const addr = document.createElement('span');
      addr.className = 'addr';
      addr.textContent = n.url.replace(/^https?:\/\//, '') + (n.token_required ? ' · needs a sign-in' : '');
      b.append(name, addr);
      b.onclick = () => pickNode(n, b);
      li.append(b);
      list.append(li);
    }
  }

  // Under the address form: a node that wants a sign-in, or one without a token of its own (`none`),
  // which answers nobody but its own computer
  function tokHint(none) {
    $('tok-hint-signin').hidden = none;
    $('tok-hint-none').hidden = !none;
    show('tok-hint');
  }

  async function pickNode(n, btn) {
    clearErr();
    if (n.token_required) {
      $('url').value = n.url;
      $('manual-box').open = true;
      tokHint(false);
      $('manual-go').focus();
      $('manual-box').scrollIntoView({ block: 'nearest' });
      return;
    }
    btn.disabled = true;
    const before = signing;
    try {
      const res = await invoke('connect_manual', { nodeUrl: n.url, token: '' });
      // (it wants a sign-in after all)
      if (before === signing) handleOutcome(res);
    } catch (e) {
      // (another sign-in was started meanwhile: that one goes on)
      if (String(e) === 'Sign-in cancelled') return;
      // A node without a token answers only at 127.0.0.1: the node on this computer, else it
      // needs a token (its config, [api] token) to be reached from here
      if (/no API token/.test(String(e))) {
        // Only the node that was found: one with another id (or none) at 127.0.0.1 is not taken
        if (n.id) {
          const here = new URL(n.url);
          here.hostname = '127.0.0.1';
          try {
            await invoke('connect_manual', { nodeUrl: here.toString().replace(/\/$/, ''), token: '', expectId: n.id });
            return;
          } catch (e2) { /* not on this computer, or another node is */ }
        }
        $('url').value = n.url;
        $('manual-box').open = true;
        tokHint(true);
        $('tok').focus();
        $('manual-box').scrollIntoView({ block: 'nearest' });
      }
      fail(e);
    } finally { btn.disabled = false; }
  }
  $('lan-again').onclick = () => searchLan();
  $('manual-box').ontoggle = () => { if ($('manual-box').open && !$('lan-list').children.length) searchLan(); };

  // The remembered node is tried again for about a minute before the page gives up: a phone
  // opening the app as Wi-Fi comes back, or a node still starting, answers a few seconds later.
  const RETRIES = [2, 3, 5, 5, 10, 10, 15, 15];
  let attempt = 0; // bumped by every new reconnect, so an older retry loop stops

  // A node on the network claims the remembered node's id from another address. Anyone can claim
  // an id, so the shell sends nothing there until the person says yes here (follow_moved).
  const MOVED = 'Moved: ';
  function askMoved(e, oldUrl) {
    const m = String(e);
    if (!m.startsWith(MOVED)) return false;
    const url = m.slice(MOVED.length);
    attempt++;
    showOnly('saved');
    show('saved-spin', false);
    clearErr();
    say((oldUrl ? 'Your node didn’t answer at ' + oldUrl + ', and a' : 'A')
      + ' node with its id answers at ' + url + '. If you moved the node or its address changed, use the new address. '
      + 'Anyone on this network can claim to be your node, so your token goes there only if you say so.');
    const yes = $('moved-yes');
    yes.textContent = 'Use ' + url;
    yes.disabled = false;
    show('moved-yes');
    show('retry');
    show('other');
    yes.onclick = async () => {
      clearErr();
      yes.disabled = true;
      try { await invoke('follow_moved', { nodeUrl: url }); } catch (err) { fail(err); show('moved-yes', false); } finally { yes.disabled = false; }
    };
    return true;
  }

  // A node that hasn't answered after this long: the page says so and offers the ways on, while
  // it keeps trying (owner's recording: ~6 s of "Connecting…" with nothing else)
  const SLOW_MS = 5000;
  async function reconnect(nodeUrl) {
    const mine = ++attempt;
    showOnly('saved');
    show('moved-yes', false);
    show('retry', false);
    show('other', false);
    show('saved-spin');
    clearErr();
    say('Connecting to ' + nodeUrl + '…');
    for (let i = 0; ; i++) {
      // Each attempt that hangs says so after SLOW_MS (a node that stops answering mid-retry too)
      const slow = setTimeout(() => {
        if (mine !== attempt) return;
        say('Your node at ' + nodeUrl + ' hasn’t answered yet. Still trying…');
        show('retry');
        show('other');
      }, SLOW_MS);
      try {
        asking = true;
        const res = await invoke('open_saved');
        clearTimeout(slow);
        if (mine === attempt) handleOutcome(res);
        return;
      } catch (e) {
        clearTimeout(slow);
        if (mine !== attempt) return;
        asking = false;
        if (askMoved(e, nodeUrl)) return;
        // Away from the node with music on this device: play it now; the app comes back to the
        // node by itself when it answers (open_offline)
        if (i === 0 && String(e).startsWith("Can't reach") && await invoke('has_downloads').catch(() => false)) {
          say(String(e) + '. Playing what this device keeps meanwhile…');
          try { await invoke('open_offline'); return; } catch (err) { /* fall through to the retries */ }
        }
        show('retry');
        show('other');
        // If open_saved started a Ring sign-in (`ring-url` showed `#connect`) and it failed or was
        // cancelled, reset the Ring UI and show the error on `#connect` (unless cancelled).
        if (!$('connect').hidden) {
          resetRingUi();
          if (String(e) !== 'Sign-in cancelled') fail(e);
          return;
        }
        // Only an unreachable node is worth waiting for; a refused token is not
        if (i >= RETRIES.length || !String(e).startsWith("Can't reach")) {
          say(String(e) + '.');
          show('saved-spin', false);
          return;
        }
        for (let left = RETRIES[i]; left > 0; left--) {
          if (left === RETRIES[i]) announce(String(e) + '. Trying again shortly.');
          $('saved-msg').textContent = String(e) + '. Trying again in ' + left + ' s…';
          await new Promise((r) => setTimeout(r, 1000));
          if (mine !== attempt) return;
        }
        say('Connecting to ' + nodeUrl + '…');
      }
    }
  }

  $('retry').onclick = async () => {
    const s = await invoke('saved');
    if (s) reconnect(s.node_url); else connectView();
  };
  $('other').onclick = async () => {
    attempt++;
    asking = false;
    $('other').disabled = true;
    $('retry').disabled = true;
    $('other').textContent = 'Leaving…';
    try {
      await invoke('forget');
      connectView();
    } catch (e) {
      fail(e);
    } finally {
      $('other').disabled = false;
      $('retry').disabled = false;
      $('other').textContent = 'Connect to another node';
    }
  };

  function openPassport(url) {
    if (!url) return;
    if (passportAt === url && Date.now() - passportTs < 3000) return;
    passportAt = url;
    passportTs = Date.now();
    window.open(url, '_blank');
  }

  function tryAutoOpenRing() {
    if (!pendingAutoOpen || !ringUrl || document.hidden) return;
    pendingAutoOpen = false;
    invoke('open_ring', { url: ringUrl }).catch(() => {});
  }
  document.addEventListener('visibilitychange', tryAutoOpenRing);
  window.addEventListener('pmdesktop:resumed', tryAutoOpenRing);

  listen('ring-url', (ev) => {
    if (!asking) return;
    // Also while reconnecting: a node that refused this device's sign-in asks for a new one
    showOnly('connect');
    const p = ev.payload || {};
    ringUrl = p.url || '';
    passportUrl = p.passport_url || '';
    $('qr').innerHTML = p.qr_svg || '';
    if (p.step) {
      $('ring-step').textContent = String(p.step);
      show('ring-step');
      announce(String(p.step));
    } else {
      show('ring-step', false);
    }
    $('ring').disabled = true;
    $('ring').textContent = 'Waiting for Pubky Ring…';
    if (passportUrl) $('passport').disabled = false;
    $('ring-cancel').disabled = false;
    $('ring-cancel').textContent = 'Cancel';
    show('ring-out');
    if (usedPassport && passportUrl && !p.step) {
      openPassport(passportUrl);
    } else if (p.auto_open && usedRingOpen && !usedPassport) {
      pendingAutoOpen = true;
      tryAutoOpenRing();
    }
  });

  // While the sign-in waits for the app to be on screen and online (ring_wait.rs).
  // Only while a sign-in runs (the button is disabled then): a late event must not relabel it.
  listen('ring-state', (ev) => { const b = $('ring'); if (b.disabled) b.textContent = String(ev.payload); });

  // Phone mode started with sign-ins it couldn't read: they were set aside (the file kept), and
  // the person is told before its page opens; Continue opens it (open_phone, src/phone.rs)
  function showAside(text) {
    show('ring-out', false);
    showOnly('aside');
    $('aside-msg').textContent = String(text);
    announce(String(text));
    $('aside-go').focus();
  }
  $('aside-go').onclick = async () => {
    clearErr();
    $('aside-go').disabled = true;
    try {
      const more = await invoke('open_phone', { seen: true });
      if (more) showAside(more);
    } catch (e) {
      connectView();
      fail(e);
    } finally {
      $('aside-go').disabled = false;
    }
  };

  function showNodeDown(res) {
    show('ring-out', false);
    showOnly('node-down');
    const name = res.node_name ? `${res.node_name} (${res.node_url})` : res.node_url;
    // (a node, or what stands before it, that answers with an error did answer)
    const why = res.message || '';
    const msg = why.startsWith('The node answered') ? `${name}: ${why}` : `${name} didn’t answer. ${why}`.trim();
    $('node-down-msg').textContent = msg;
    show('node-down-phone', !!res.phone_available);
    announce(msg);
    $('node-down-retry').focus();
  }

  // The node belongs to someone else than who signs in, or the app doesn't know who does (by
  // address): the page names its owner, and Pubky Ring is asked only after the press here
  // (sign_in_there). What a node says about itself is its own claim, so the words say who says it.
  let othersNode = null;
  function showOthers(res) {
    // (whatever asked before this is over: its late answer changes nothing here)
    signing++;
    attempt++;
    asking = false;
    resetRingUi();
    showOnly('others');
    othersNode = { owner: res.owner, nodeUrl: res.node_url };
    const node = res.node_name ? `${res.node_name} (${res.node_url})` : `The node at ${res.node_url}`;
    // (a name that is only the short key isn't said twice)
    const owner = res.owner_name === res.owner_key ? res.owner_name : `${res.owner_name} (${res.owner_key})`;
    $('others-title').textContent = `This node says it belongs to ${res.owner_name}`;
    $('others-msg').textContent = `${node}: the owner is ${owner}.${res.account ? ` You are signing in as ${res.account}.` : ''}`;
    $('others-help').textContent = (res.account ? `This works if ${res.owner_name} gave you music access.` : `Sign in as ${res.owner_name}, or as someone they gave music access.`)
      + ' With music access you play their library on this device and in the zones they opened to you; this device doesn’t become a zone. Your collections, bookmarks, tags and streaming accounts stay yours.';
    $('others-go').textContent = res.account ? `Sign in as ${res.account}` : 'Sign in with Pubky Ring';
    $('others-go').disabled = false;
    announce(`${$('others-title').textContent}. ${$('others-msg').textContent}`);
    $('others-go').focus();
  }

  function showNoNodeDesktop() {
    show('ring-out', false);
    showOnly('no-node-desktop');
    announce('No node found');
    $('no-node-address').focus();
  }

  function showRecordErr(message) {
    show('ring-out', false);
    showOnly('record-err');
    $('record-err-msg').textContent = String(message);
    announce(String(message));
    $('record-err-retry').focus();
  }

  function handleOutcome(res) {
    if (!res || typeof res !== 'object') return;
    switch (res.outcome) {
      case 'connected': return;
      case 'phone_notice': showAside(res.notice); return;
      case 'leave_notice': connectView(); return;
      case 'no_node_desktop': showNoNodeDesktop(); return;
      case 'node_unreachable': showNodeDown(res); return;
      case 'record_failed': showRecordErr(res.message); return;
      case 'others_node': showOthers(res); return;
      default: return;
    }
  }

  async function startSignIn(mode) {
    clearErr();
    if ($('ring').disabled) return;
    const mine = ++signing;
    usedRingOpen = false;
    usedPassport = mode === 'passport';
    pendingAutoOpen = false;
    ringUrl = '';
    passportUrl = '';
    $('ring').disabled = true;
    $('passport').disabled = true;
    $('ring').textContent = 'Starting…';
    asking = true;
    try {
      const res = await invoke('sign_in');
      if (mine === signing) handleOutcome(res);
    } catch (e) {
      if (mine === signing && String(e) !== 'Sign-in cancelled' && !askMoved(e)) fail(e);
    } finally {
      if (mine === signing) { asking = false; resetRingUi(); }
    }
  }

  $('ring').onclick = () => startSignIn('ring');
  if ($('use-kept')) {
    $('use-kept').onclick = async () => {
      clearErr();
      if ($('use-kept').disabled) return;
      usedRingOpen = false;
      usedPassport = false;
      $('use-kept').disabled = true;
      $('back-phone').disabled = true;
      $('ring').disabled = true;
      $('passport').disabled = true;
      $('use-kept').textContent = 'Finding your node…';
      try {
        await goOn('connect_with_kept');
      } finally {
        resetRingUi();
      }
    };
  }
  if ($('leave-retry')) {
    $('leave-retry').onclick = async () => {
      clearErr();
      $('leave-retry').disabled = true;
      if ($('leave-dismiss')) $('leave-dismiss').disabled = true;
      $('leave-retry').textContent = 'Trying again…';
      try {
        const res = await invoke('retry_leave_sign_out');
        if (res && res.ok) {
          showLeaveNote(res.next || null);
          announce('Signed out on the node.');
        } else if (res && res.api_token) {
          showLeaveNote({ node: (currentLeaveNode && currentLeaveNode.node) || '', api_token: true });
          announce(res.message || '');
        } else {
          fail(res && res.message ? `Still couldn’t sign out: ${res.message}` : 'Still couldn’t sign out.');
        }
      } catch (e) {
        fail(e);
      } finally {
        $('leave-retry').disabled = false;
        if ($('leave-dismiss')) $('leave-dismiss').disabled = false;
        $('leave-retry').textContent = 'Try signing out again';
      }
    };
  }
  if ($('leave-dismiss')) {
    $('leave-dismiss').onclick = async () => {
      clearErr();
      $('leave-dismiss').disabled = true;
      if ($('leave-retry')) $('leave-retry').disabled = true;
      try {
        const next = await invoke('dismiss_leave_notice');
        showLeaveNote(next || null);
      } catch (e) {
        fail(e);
      } finally {
        $('leave-dismiss').disabled = false;
        if ($('leave-retry')) $('leave-retry').disabled = false;
      }
    };
  }
  if ($('back-phone')) {
    $('back-phone').onclick = async () => {
      clearErr();
      if ($('back-phone').disabled) return;
      $('back-phone').disabled = true;
      if ($('use-kept')) $('use-kept').disabled = true;
      try {
        const notice = await invoke('resume_phone');
        if (notice) showAside(notice);
      } catch (e) {
        fail(e);
        if ($('back-phone')) $('back-phone').disabled = false;
        if ($('use-kept')) $('use-kept').disabled = false;
      }
    };
  }
  $('passport').onclick = () => {
    clearErr();
    if (passportUrl && $('ring').disabled) {
      usedPassport = true;
      usedRingOpen = false;
      openPassport(passportUrl);
      return;
    }
    startSignIn('passport');
  };

  $('ring-open').onclick = () => {
    usedRingOpen = true;
    usedPassport = false;
    if (ringUrl) invoke('open_ring', { url: ringUrl }).catch(fail);
  };
  // Stops the running sign-in; sign_in then ends with 'Sign-in cancelled'.
  // An approval already being finished is not cut off: the button says so until the sign-in ends.
  $('ring-cancel').onclick = () => {
    $('ring-cancel').disabled = true;
    $('ring-cancel').textContent = 'Cancelling…';
    invoke('ring_cancel').catch(fail);
  };

  // Go on with the approval at hand (retry_sign_in, sign_in_there): its answer, unless Back was
  // pressed since
  async function goOn(command, args) {
    const mine = ++signing;
    asking = true;
    try {
      const res = await invoke(command, args);
      if (mine === signing) { asking = false; handleOutcome(res); }
    } catch (e) {
      if (mine !== signing) return;
      asking = false;
      if (String(e) === 'Sign-in cancelled') {
        // (an address tried meanwhile on this page may have said why it failed: that stays)
        if ($('connect').hidden) connectView(); else resetRingUi();
      } else if (!askMoved(e)) {
        connectView();
        fail(e);
      }
    }
  }

  $('node-down-retry').onclick = async () => {
    clearErr();
    $('node-down-retry').disabled = true;
    $('node-down-phone').disabled = true;
    $('node-down-retry').textContent = 'Trying again…';
    try {
      await goOn('retry_sign_in');
    } finally {
      $('node-down-retry').disabled = false;
      $('node-down-phone').disabled = false;
      $('node-down-retry').textContent = 'Try again';
    }
  };
  $('node-down-phone').onclick = async () => {
    clearErr();
    // (phone mode opens by itself from here on: Back would only seem to stop it)
    const off = (on) => ['node-down-phone', 'node-down-retry', 'node-down-back'].forEach((id) => { $(id).disabled = on; });
    off(true);
    const mine = ++signing;
    try {
      const res = await invoke('use_phone_for_now');
      if (mine === signing) handleOutcome(res);
    } catch (e) {
      if (mine !== signing) return;
      connectView();
      fail(e);
    } finally {
      off(false);
    }
  };
  $('node-down-back').onclick = backToStart;

  $('others-go').onclick = async () => {
    clearErr();
    $('others-go').disabled = true;
    $('others-go').textContent = 'Starting…';
    // (a Passport log in from before isn't this one's)
    usedPassport = false;
    await goOn('sign_in_there', othersNode);
  };
  $('others-back').onclick = backToStart;

  $('no-node-address').onclick = () => {
    connectView();
    $('manual-box').open = true;
    $('url').focus();
    $('manual-box').scrollIntoView({ block: 'nearest' });
  };
  $('no-node-back').onclick = backToStart;

  $('record-err-retry').onclick = async () => {
    clearErr();
    $('record-err-retry').disabled = true;
    $('record-err-retry').textContent = 'Trying again…';
    try {
      await goOn('retry_sign_in');
    } finally {
      $('record-err-retry').disabled = false;
      $('record-err-retry').textContent = 'Try again';
    }
  };
  $('record-err-back').onclick = backToStart;

  $('manual').onsubmit = async (ev) => {
    ev.preventDefault();
    clearErr();
    const btn = ev.submitter || $('manual').querySelector('button');
    btn.disabled = true;
    const before = signing;
    try {
      const res = await invoke('connect_manual', { nodeUrl: $('url').value, token: $('tok').value });
      if (before === signing) handleOutcome(res);
    } catch (e) {
      // (another sign-in was started meanwhile: that one goes on)
      if (String(e) !== 'Sign-in cancelled') fail(e);
    } finally {
      btn.disabled = false;
    }
  };

  // Phone mode chosen before (and no node since): open it again
  async function openPhone() {
    showOnly('saved');
    show('retry', false);
    show('other', false);
    show('saved-spin');
    say('Opening Odeion on this phone…');
    try {
      const notice = await invoke('open_phone');
      if (notice) {
        show('saved-spin', false);
        showAside(notice);
      }
    } catch (e) {
      show('saved-spin', false);
      connectView();
      fail(e);
    }
  }

  const start = () => invoke('saved')
    .then(async (s) => {
      if (s) return reconnect(s.node_url);
      const notice = await invoke('leave_notice').catch(() => null);
      if (notice && (notice.node || notice.unreadable)) return connectView();
      const phone = await invoke('phone_saved').catch(() => null);
      return phone ? openPhone() : connectView();
    })
    .catch(fail);

  // A crash last time: show its report first, and reconnect only after Continue, so a crash on
  // reconnecting cannot loop (src/crash.rs).
  function showCrash(text) {
    $('crash-text').textContent = text;
    // The newest entry's title, in words above the details ("Java exception on thread …")
    const titles = text.split('\n').filter((l) => l.startsWith('== '));
    $('crash-first').textContent = (titles[titles.length - 1] || '').replace(/^== .*?[+-]\d{4}: /, '').replace(/^== /, '');
    show('crash');
    const copy = async () => {
      try { await navigator.clipboard.writeText(text); $('crash-copy').textContent = 'Copied'; return; } catch (e) { /* older WebViews */ }
      const r = document.createRange(); r.selectNodeContents($('crash-text'));
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
      try { document.execCommand('copy'); $('crash-copy').textContent = 'Copied'; } catch (e) { $('crash-copy').textContent = 'Selected: copy it'; }
    };
    $('crash-copy').onclick = copy;
    $('crash-share').onclick = () => invoke('crash_share', { text }).catch(copy);
    $('crash-go').onclick = async () => { try { await invoke('crash_dismiss'); } catch (e) { /* carry on */ } show('crash', false); start(); };
  }

  invoke('crash_report').then((t) => (t ? showCrash(t) : start())).catch(start);
})();
