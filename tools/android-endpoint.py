#!/usr/bin/env python3
"""The phone as a zone, on an Android emulator (CI: android.yml, phone-as-zone; release.yml, android-emulator).

The release APK is installed and connected by address to a node on the host
(the emulator's LAN address on port 17788, through adb reverse) over plain http,
and must show the node's page.
Its built-in player (AAudio through cpal)
must become a zone that plays a track in real time, and keep playing with the
app in the background: the foreground service (PlayerService.kt) keeps the
process alive.

The in-app player ("This phone" in the page) is the app's own player (crates/pm-app-player,
src/native.rs): a song started in the page plays through the phone's output, not the WebView's
<audio>. The app logs what it plays and the path ("the app's own player: playing ..., path ...")
and where it is every 5 s; it must play in real time, in the background too, while the node's zone
on the same output stays silent; the node then playing that zone pauses the app's player (one
stream per output).

Last, offline: the song is downloaded in the app (Library › Songs › its ⋯ menu › Download), then
the song plays from the phone's copy while connected ("from this device"); then airplane mode is on
(`cmd connectivity airplane-mode enable`) and the node stopped; the app, started again, opens what
it keeps and the song plays from the phone's copy through the app's own player, in real time, also
in the background with the screen off. Seek and next aren't driven here (one song; the fixture
pages check them).

The emulator is behind its own NAT, so the node cannot reach the address the
app registers itself under (the emulator's own LAN address). This script makes
that address reach the phone: it adds it to the runner's loopback and relays it
through `adb forward` to the player's port. The app's own registration (its
address and the player's key, which only it and the node know) then works as on
a phone on a home network; the node plays only with that key (protocol 2).

Then, as a phone does on later days:
- on Android 13+ the app is installed without granting anything, and the notification
  permission is refused, as a cautious owner would;
- the app is stopped and started again: it reconnects to the saved node by itself and its
  player service starts again (the path a first-launch test never takes);
- the app is made to crash (`am crash`): on the next launch it shows the crash report
  ("closed unexpectedly", tools/release/android/CrashReport.kt), and Continue carries on.

While the phone's zone plays, the system's media controls (tools/release/android/MediaControl.kt,
crates/pm-desktop/src/media.rs): `dumpsys media_session` shows the app's session active with the
track's title and PLAYING; KEYCODE_MEDIA_NEXT moves the node's queue; one volume: Android's media
volume is the zone's (set at 0, KEYCODE_VOLUME_UP raises it one step and the node reads it back,
the node's set moves it back to 0); a network zone (the node's null output with a percent volume)
chosen in the page gets the volume keys as its own volume, Android's media volume untouched.
Screenshots of the media notification and the lock screen; the lock screen's is taken only once the
keyguard is showing (`dumpsys window policy`, the screen awake) with the track on it (the screen's
uiautomator dump; where uiautomator cannot dump the lock screen because the playing track's progress
never lets System UI go idle, System UI's lock-screen window holding the focus and the app's media
session playing that track), else the run fails. Volumes stay at 0-5 %.

Usage: android-endpoint.py <apk> <pm-node binary> <out dir>
       android-endpoint.py --self-test   (the lock-screen decision on synthetic dumps; no adb)
"""
import html
import json
import ipaddress
import os
import re
import secrets
import selectors
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import wave
from pathlib import Path
from urllib.parse import urlsplit

PKG = "to.synonym.pubkymusic"
NODE = os.environ.get("PM_TEST_NODE", "http://127.0.0.1:7788")
# An API token made per run, required even over the emulator's adb-reverse connection.
TOKEN = secrets.token_hex(16)
SELF_TEST = sys.argv[1:] == ["--self-test"]
if not SELF_TEST:
    apk, node_bin, out = sys.argv[1], sys.argv[2], Path(sys.argv[3])
reverse_installed = False


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {str(msg).replace(TOKEN, '[redacted]')}", flush=True)


def adb(*args, check=True):
    try:
        r = subprocess.run(["adb", *args], capture_output=True, text=True, timeout=120)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"adb {' '.join(args)} timed out".replace(TOKEN, "[redacted]")) from None
    if check and r.returncode != 0:
        raise RuntimeError(f"adb {' '.join(args)}: {r.stderr.strip() or r.stdout.strip()}".replace(TOKEN, "[redacted]"))
    return r.stdout


def guest_http_status(host, port):
    """Probe from Android without credentials; retain only the HTTP status, never the body."""
    request = f"GET /v1/info HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n"
    proc = subprocess.Popen(["adb", "shell", "toybox", "nc", "-w", "5", host, str(port)],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        # Keep stdin open until the response: nc half-closes its socket on EOF, and adb
        # reverse can then tear down both directions before the node's reply arrives.
        proc.stdin.write(request.encode())
        proc.stdin.flush()
        deadline = time.monotonic() + 10
        response = b""
        with selectors.DefaultSelector() as ready:
            ready.register(proc.stdout, selectors.EVENT_READ)
            while len(response) < 4096:
                if not ready.select(max(0, deadline - time.monotonic())):
                    return "timeout"
                chunk = os.read(proc.stdout.fileno(), 4096 - len(response))
                if not chunk:
                    code = proc.wait(timeout=2)
                    return f"exit {code}" if code else "no HTTP response"
                response += chunk
                if b"\n" in response:
                    status = re.match(rb"HTTP/1\.[01] (\d{3})\b", response)
                    return status.group(1).decode() if status else "no HTTP response"
        return "invalid HTTP status"
    except BrokenPipeError:
        return "request pipe closed"
    finally:
        # This is the subprocess we just created, not the adb server or any other client.
        try:
            proc.stdin.close()
        except BrokenPipeError:
            pass
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        proc.stdout.close()


def emulator_route(wait=90):
    """`ip -4 route get 10.0.2.2` on the emulator, once its network is up. Right after boot an API 35
    emulator can answer "Network is unreachable" for a while (runs 43031386416 and 43031392735
    failed 2 s after the install); any other answer or error is returned or raised at once."""
    end = time.monotonic() + wait
    waited = False
    while True:
        try:
            return adb("shell", "ip", "-4", "route", "get", "10.0.2.2")
        except RuntimeError as e:
            if "Network is unreachable" not in str(e) or time.monotonic() > end:
                raise
        if not waited:
            log("the emulator's network is not up yet; waiting for it")
            waited = True
        time.sleep(3)


def guest_address():
    """The emulator's own LAN address, from its route to the runner."""
    src = re.search(r"\bsrc ([0-9.]+)\b", emulator_route())
    if not src:
        raise RuntimeError("cannot find the emulator's LAN address for the fixture")
    guest = ipaddress.IPv4Address(src.group(1))
    if guest.is_loopback or guest.is_unspecified or not guest.is_private:
        raise RuntimeError("the emulator fixture needs a private non-loopback LAN address")
    return str(guest)


def prepare_node_transport(wait=60):
    """Wire the emulator to this runner's fixture before starting the app, without a fallback.

    Run 42581763874 reached connect_manual but timed out at 10.0.2.2 while the host node
    answered. Record that alias separately; use adb reverse for a stable fixture route, as
    the update/Ring probes do. The real app still submits the token and connects over HTTP.
    """
    global reverse_installed
    node = urlsplit(NODE)
    if node.scheme != "http" or node.hostname not in ("127.0.0.1", "localhost"):
        raise RuntimeError("PM_TEST_NODE must name the HTTP fixture on the runner's loopback")
    port = node.port or 80
    guest = guest_address()
    log(f"diagnostic host alias without a token: {guest_http_status('10.0.2.2', port)}")
    # On the device, reverse tcp:<port> listens on all interfaces. Use its LAN address:
    # loopback would make player::plan test the node-on-this-machine mode instead.
    adb("reverse", "--no-rebind", "tcp:17788", f"tcp:{port}")
    reverse_installed = True
    end = time.monotonic() + wait
    waited = False
    while True:
        status = guest_http_status(guest, 17788)
        # Only "exit 1" is tried again: `nc` failed, normally because it could not connect. Seconds
        # after boot the emulator's network is still coming up, and its address can still change (run
        # 51227488058). Any answer, or none within the time, is final.
        if status != "exit 1" or time.monotonic() > end:
            break
        if not waited:
            log("the emulator cannot connect yet; waiting for its network")
            waited = True
        time.sleep(3)
        guest = guest_address()
    if status != "401":
        raise RuntimeError(f"emulator fixture preflight must refuse an absent token with 401; got {status}")
    log("emulator fixture reachable through adb reverse; an absent token is refused (401)")
    return f"{guest}:17788"


def cleanup_node_transport():
    """Remove only the reverse mapping successfully created by this run."""
    global reverse_installed
    if reverse_installed:
        adb("reverse", "--remove", "tcp:17788", check=False)
        reverse_installed = False


def run_ui_tour():
    """Every enabled tour is an acceptance gate; no report-only mode."""
    if not os.environ.get("PM_UI_TOUR"):
        return
    import importlib.util
    spec = importlib.util.spec_from_file_location("android_ui_tour", Path(__file__).with_name("android-ui-tour.py"))
    tour = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tour)
    tour.run({"adb": adb, "api": api, "shot": shot, "ui_nodes": ui_nodes, "tap": tap,
              "center": center, "until": until, "log": log, "out": out,
              "apk": apk, "node_bin": node_bin, "package": PKG})


def api(method, path, body=None, timeout=30):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        NODE + path,
        data=data,
        method=method,
        headers={"content-type": "application/json", "authorization": f"Bearer {TOKEN}"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"{method} {path}: {e.code} {e.read().decode(errors='replace')}") from None
    return json.loads(raw) if raw else None


class AppNotResponding(Exception):
    """The app's own "isn't responding" dialog is on the screen: a failure at once, not something
    to wait behind. Not a RuntimeError, so the `except RuntimeError` fallbacks (type again, tap
    another control, "no Pause showing") let it through instead of going on behind the dialog."""


def until(what, fn, timeout=60, every=1.0):
    end = time.time() + timeout
    while True:
        try:
            v = fn()
            if v:
                return v
        except AppNotResponding:
            raise
        except Exception as e:  # noqa: BLE001 (retried until the deadline)
            last = e
        else:
            last = None
        if time.time() > end:
            raise RuntimeError(f"timed out waiting for {what}" + (f" (last error: {last})" if last else ""))
        time.sleep(every)


def fresh_logcat():
    """Start the log over for the next attempt, keeping what came before (logcat-<n>.txt in the
    artifact), so a failure after a retry still shows why the first attempt ended."""
    log_file = out / "logcat.txt"
    if log_file.exists():
        n = len(list(out.glob("logcat-*.txt"))) + 1
        (out / f"logcat-{n}.txt").write_bytes(log_file.read_bytes())
    log_file.write_text("")


def logcat():
    return (out / "logcat.txt").read_text(errors="replace") if (out / "logcat.txt").exists() else ""


# ActivityManager killing the app itself, which is not a crash: e.g. "depends on provider
# com.google.android.gms/.fonts.provider.FontsProvider in dying proc com.google.android.gms.persistent"
# when Play services restarts on the emulator (release run 167, API 33)
KILLED = re.compile(r"Killing \d+:" + re.escape(PKG) + r"/\S+ \(adj -?\d+\): (.*)")


def system_kills():
    return KILLED.findall(logcat())


def until_alive(what, fn, seen, timeout=60, every=1.0):
    """Wait for `fn()` unless Android killed the app (`len(system_kills()) > seen`), in which
    case raise RuntimeError at once instead of waiting out the full timeout."""
    def check():
        if len(system_kills()) > seen:
            return ("killed", system_kills()[-1])
        v = fn()
        return ("ok", v) if v else None

    kind, val = until(what, check, timeout=timeout, every=every)
    if kind == "killed":
        raise RuntimeError(f"Android killed the app while waiting for {what} ({val})")
    return val


def registered(since=0):
    """The first registration result since launch; a later success cannot hide a failure."""
    event = re.search(r"[^\n]*(?:player registered with the node|player not registered|no player:)[^\n]*", logcat()[since:])
    if not event:
        return None
    line = event.group(0)
    address = re.search(r"\baddress=(\S+)", line)
    if address:
        return ("player registered with the node" in line, address.group(1))
    raise RuntimeError(f"player could not register: {line.strip()}".replace(TOKEN, "[redacted]"))


# (any case: the API 37 image says "DON’T ALLOW")
PROMPT = re.compile(r'text="(Don.t allow|Deny)"', re.I)


def permission_window(displays):
    """Whether Android's permission dialog has the focus in `dumpsys window displays`. A dump can still
    hold the dialog after the tap that closed it. Its "Don't allow" lies over Home's "Shuffle my music":
    a second tap started a song in the app, whose paused session then hid the phone's zone from the
    media controls (run 52947822766)."""
    return bool(re.search(r"\bmCurrentFocus=Window\{[^\n}]*\bpermissioncontroller/", displays))


# The home app, in its dialog's title ("Pixel Launcher isn't responding")
LAUNCHER = re.compile(r"\blauncher", re.I)


def not_responding(nodes):
    """An "isn't responding" dialog in a dump: None when there is none; ("app", title, None) when it
    is the app's own (a failure, never waited out); ("system", title, the button to tap or None) for
    another app's: Close app for the launcher, Wait for any other. The dump holds only the dialog,
    so nothing behind it is found while it shows (runs 45034884139, twice).

    Waiting for the launcher does not help. emulator-runner presses a key as soon as the emulator
    has booted; on API 35 the launcher, still starting, can take more than Android's 5 s to answer
    it, and then never does: after each Wait the dialog was back 5 s later, for the whole run, while
    the launcher itself went on working. Closed, it is started again when the home screen is needed."""
    anr = next((n for n in nodes if re.search(r'text="[^"]*isn\S{0,6}t responding', n)), None)
    if not anr:
        return None
    title = html.unescape(re.search(r'text="([^"]*)"', anr).group(1))
    if re.search(r"odeion|pubky", title, re.I):
        return ("app", title, None)
    wait = next((n for n in nodes if re.search(r'resource-id="android:id/aerr_wait"|text="Wait"', n)), None)
    close = next((n for n in nodes if re.search(r'resource-id="android:id/aerr_close"|text="Close app"', n)), None)
    return ("system", title, (close if LAUNCHER.search(title) else None) or wait)


def update_offer(nodes):
    """The app's own "Update Odeion" question (AppUpdate.ask) in a dump: its Later button, else None.
    An APK built for the edge channel asks it at start whenever the edge release has a newer version
    code than its own, which happens to a release run built just before a newer edge published (12-15:
    dispatch #636 at 103371dd under edge #637). The dialog covers the connect page, so every wait behind
    it timed out on "Or connect by address", and a rerun keeps the old number and fails the same way."""
    title = any(re.search(r'resource-id="android:id/alertTitle"', n) and re.search(r'\stext="Update Odeion"', n)
                for n in nodes)
    if not title:
        return None
    return next((n for n in nodes if re.search(r'resource-id="android:id/button2"', n)
                 or re.search(r'\stext="later"', n, re.I)), None)


def ui_nodes(evidence=False):
    """The screen's nodes; Android 13+'s notification prompt, whenever it shows, is refused, the
    app's own update question is answered with Later (the APK under test is what is checked, not
    a newer edge), and another app's "isn't responding" dialog is answered (see not_responding). The app's own such dialog
    raises AppNotResponding, except with `evidence` (the screen as it is, for a failure's
    artifact: saving it must not hide the failure being reported)."""
    for _ in range(4):
        try:
            adb("shell", "uiautomator", "dump", "/sdcard/ui.xml")
        except RuntimeError as e:
            # uiautomator itself crashed on its way out ("Bad file descriptor"): read once more
            if "dumped to" not in str(e):
                raise
            log("uiautomator crashed after its dump: reading the screen once more")
            time.sleep(1)
            adb("shell", "uiautomator", "dump", "/sdcard/ui.xml")
        xml = adb("exec-out", "cat", "/sdcard/ui.xml")
        nodes = re.findall(r"<node [^>]*>", xml)
        prompt = next((n for n in nodes if PROMPT.search(n)), None)
        if prompt:
            if not permission_window(adb("shell", "dumpsys", "window", "displays")):
                log("the notification prompt in the dump is not on the screen: not tapped")
                time.sleep(1)
                continue
            x, y = center(prompt)
            adb("shell", "input", "tap", str(x), str(y))
            log("notifications refused")
            time.sleep(1)
            continue
        later = update_offer(nodes)
        if later:
            x, y = center(later)
            adb("shell", "input", "tap", str(x), str(y))
            log("the app offered an update (a newer edge release than this APK): tapped Later")
            time.sleep(1)
            continue
        stuck = not_responding(nodes)
        if stuck and stuck[0] == "app":
            if evidence:
                return nodes
            raise AppNotResponding(f"the app itself is not responding ({stuck[1]!r})")
        if stuck and stuck[2]:
            x, y = center(stuck[2])
            adb("shell", "input", "tap", str(x), str(y))
            said = re.search(r'\stext="([^"]*)"', stuck[2])
            log(f"a system app was not responding ({stuck[1]!r}): tapped {said.group(1) if said else 'its button'}")
            time.sleep(2)
            continue
        return nodes
    return nodes


def box(node):
    m = re.search(r'bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"', node)
    return tuple(map(int, m.groups()))


def offscreen(node, nodes=None):
    x1, y1, x2, y2 = box(node)
    if x2 <= x1 or y2 <= y1:
        return True
    if nodes:
        wv = next((n for n in nodes if 'class="android.webkit.WebView"' in n), None)
        if wv:
            wx1, wy1, wx2, wy2 = box(wv)
            if wx2 > wx1 and wy2 > wy1:
                cx, cy = (x1 + x2) // 2, (y1 + y2) // 2
                return not (wx1 <= cx < wx2 and wy1 <= cy < wy2)
    return False


def center(node):
    x1, y1, x2, y2 = box(node)
    return (x1 + x2) // 2, (y1 + y2) // 2


def find(pred):
    return next((n for n in ui_nodes() if pred(n)), None)


def named(label):
    """A node whose name (content-desc) or text is exactly `label`, read back from the dump's XML
    escaping. A song row's buttons are named after the song ("More for Tone", "Play Tone"), not
    after their tooltip ("More", "Play from here"). A WebView that adds the tooltip after the name
    ("More for Tone, More") still counts."""
    def pred(n):
        return any(v == label or v.startswith(label + ", ")
                   for v in map(html.unescape, re.findall(r'\s(?:content-desc|text)="([^"]*)"', n)))
    return pred


def _scroll_down(nodes=None):
    """Swipe up inside the visible WebView (avoiding an open on-screen keyboard) to bring
    lower controls into view; falls back to screen-middle coordinates if no WebView box is found."""
    wv = next((n for n in (nodes if nodes is not None else ui_nodes())
               if 'class="android.webkit.WebView"' in n and not offscreen(n)), None)
    if wv:
        x1, y1, x2, y2 = box(wv)
        cx = (x1 + x2) // 2
        y_start = y1 + (y2 - y1) * 3 // 4
        y_end = y1 + (y2 - y1) // 4
        adb("shell", "input", "swipe", str(cx), str(y_start), str(cx), str(y_end), "300")
    else:
        adb("shell", "input", "swipe", "500", "1200", "500", "500", "300")


def tap(pred, what):
    """Tap a node once the screen holds still: the same node at the same place in two dumps a second
    apart. The connect page lays itself out again while the app looks for nodes on the network
    ("Search again", "None found"), and a tap made during that lands on whatever moved under it
    (CI: the address field never opened, run 42368568855)."""
    seen = []

    def steady(require_onscreen=False):
        seen[:] = ui_nodes()
        a = next((n for n in seen if pred(n)), None)
        if not a or (require_onscreen and offscreen(a, seen)):
            return None
        time.sleep(1)
        seen[:] = ui_nodes()
        b = next((n for n in seen if pred(n)), None)
        if not b or (require_onscreen and offscreen(b, seen)):
            return None
        return b if center(a) == center(b) else None

    node = until(what, steady, timeout=90, every=1)
    for _ in range(3):
        if not offscreen(node, seen):
            break
        _scroll_down(seen)
        try:
            node = until(what, lambda: steady(require_onscreen=True), timeout=5, every=1)
            break
        except RuntimeError:
            node = until(what, steady, timeout=30, every=1)
    if offscreen(node, seen):
        raise RuntimeError(f"{what} remained off screen after scrolling")
    x, y = center(node)
    adb("shell", "input", "tap", str(x), str(y))
    log(f"tapped {what} at {x},{y}")


def _node_text(node):
    m = re.search(r' text="([^"]*)"', node or "")
    return html.unescape(m.group(1)) if m else ""


def _editable_texts(nodes, exclude_pred):
    return [_node_text(n) for n in nodes if ("EditText" in n or 'editable="true"' in n) and not exclude_pred(n)]


def _confirm_unreadable_focus(pred, before_nodes):
    before_others = _editable_texts(before_nodes, pred)
    before_target = _node_text(next((n for n in before_nodes if pred(n)), ""))
    adb("shell", "input", "text", "pmchk")
    after_nodes = ui_nodes()
    after_others = _editable_texts(after_nodes, pred)
    after_target = _node_text(next((n for n in after_nodes if pred(n)), ""))
    if after_others != before_others:
        adb("shell", "input", "keyevent", *["KEYCODE_DEL"] * 5)
        return False
    return after_target != before_target


def type_into(pred, what, text, readable=True):
    """Type into a text field once it has the focus, and (when the field shows what it holds) check
    that all of it landed. Keys sent before a WebView field takes the focus, or while the page
    redraws the form, are lost: the address field once held "10" of "10.0.2.2:7788" (run
    42536847482). This is the harness typing, not the check: the field is cleared and typed into
    again, three times at most."""
    for attempt in range(3):
        tap(pred, what)
        try:
            until(f"{what} to take the focus", lambda: (find(pred) or "").find('focused="true"') >= 0, timeout=10, every=1)
        except RuntimeError as e:
            if attempt < 2:
                log(f"{e} (attempt {attempt + 1}): tapping again")
                continue
            if not readable:
                nodes = ui_nodes()
                target = next((n for n in nodes if pred(n)), "")
                other_focused = any(("EditText" in n or 'editable="true"' in n) and not pred(n) and 'focused="true"' in n for n in nodes)
                if not target or "focused=" in target or other_focused or not _confirm_unreadable_focus(pred, nodes):
                    log(f"{e} (attempt {attempt + 1}): not typing")
                    continue
                log(f"{e}; target accepted canary with no other field changed, typing")
            else:
                log(f"{e}; typing all the same")
        adb("shell", "input", "keyevent", "KEYCODE_MOVE_END", *["KEYCODE_DEL"] * 40)
        adb("shell", "input", "text", text)
        if not readable:
            return
        try:
            until(f"{what} to hold what was typed", lambda: f'text="{text}"' in (find(pred) or ""), timeout=10, every=1)
            return
        except RuntimeError:
            held = re.search(r' text="([^"]*)"', find(pred) or "")
            log(f"{what} holds {held.group(1) if held else None!r}, not {text!r} (attempt {attempt + 1}): typing again")
    raise RuntimeError(f"{what} never {'took the focus' if not readable else f'held {text!r}'} after three tries")


def shot(name):
    png = subprocess.run(["adb", "exec-out", "screencap", "-p"], capture_output=True, timeout=60).stdout
    (out / f"{name}.png").write_bytes(png)


def check_status_bar():
    """The page starts below the status bar (Tauri draws edge to edge; android-patch.py pads)."""
    win = adb("shell", "dumpsys", "window")
    bars = [int(m.group(1)) for m in re.finditer(r"type=statusBars[^\n]*?frame=\[\d+,\d+\]\[\d+,(\d+)\]", win)]
    menu = next((n for n in ui_nodes() if 'content-desc="Menu"' in n or 'text="Menu"' in n), None)
    if not bars or not menu:
        log(f"status bar check skipped (status bar frame found: {bool(bars)}, menu found: {bool(menu)})")
        return
    top = int(re.search(r'bounds="\[\d+,(\d+)\]', menu).group(1))
    assert top >= max(bars), f"the status bar (to y={max(bars)}) covers the node's menu (top y={top})"
    log(f"the node's menu (y={top}) is below the status bar (y<{max(bars)})")


def zone_state(zid, timeout=30):
    return api("GET", f"/v1/zones/{zid}", timeout=timeout)


def stream_music():
    """Android's media volume as (index, max): `cmd media_session volume --get` where it answers,
    else `dumpsys audio` (the STREAM_MUSIC block: its Max, and Current for the device it plays on).
    What each said goes to volume-cmd.txt."""
    seen = []
    for cmd in (["cmd", "media_session", "volume", "--stream", "3", "--get"], ["media", "volume", "--stream", "3", "--get"]):
        r = subprocess.run(["adb", "shell", *cmd], capture_output=True, text=True, timeout=30)
        seen.append(f"$ {' '.join(cmd)}\n{r.stdout}{r.stderr}")
        m = re.search(r"volume is (\d+) in range \[(\d+)\.\.(\d+)\]", r.stdout + r.stderr)
        if m:
            return int(m.group(1)), int(m.group(3))
    d = adb("shell", "dumpsys", "audio", check=False)
    block = re.search(r"- STREAM_MUSIC:(.*?)(?:\n- STREAM_|\Z)", d, re.S)
    found = None
    if block:
        b = block.group(1)
        top = re.search(r"Max:\s*(\d+)", b)
        cur = re.search(r"Current:\s*([^\n]*)", b)
        dev = re.search(r"Devices:\s*([^\s(]+)", b)
        if top and cur:
            pairs = re.findall(r"\(([^)]*)\):\s*(\d+)", cur.group(1))
            pick = next((v for n, v in pairs if dev and n == dev.group(1)), pairs[0][1] if pairs else None)
            if pick is not None:
                found = (int(pick), int(top.group(1)))
        seen.append("dumpsys audio STREAM_MUSIC:" + b[:600])
    with open(out / "volume-cmd.txt", "a") as f:
        f.write("\n".join(seen) + f"\n=> {found}\n\n")
    return found


def set_stream_music(index):
    """Android's media volume to `index`; down to 0 by the volume-down key where the shell can't set
    it (the app on screen: its local session takes the key, as a phone's own button)."""
    for cmd in (["cmd", "media_session", "volume", "--stream", "3", "--set", str(index)], ["media", "volume", "--stream", "3", "--set", str(index)]):
        subprocess.run(["adb", "shell", *cmd], capture_output=True, text=True, timeout=30)
        s = stream_music()
        if s and s[0] == index:
            return s
    if index == 0:
        for _ in range(60):
            s = stream_music()
            if s and s[0] == 0:
                return s
            adb("shell", "input", "keyevent", "KEYCODE_VOLUME_DOWN")
            time.sleep(0.3)
    raise AssertionError(f"cannot set Android's media volume to {index} (now {stream_music()})")


def percent_of(index, top):
    """pm-out-local's media_volume::percent_of: 100 only at the top index."""
    return 100 if index >= top else min(99, (index * 100 + top // 2) // top)


def session_block(text, pkg=PKG):
    """The app's own block in `dumpsys media_session` (from its `package=` line up to the next
    session's header, at most 30 lines), or "": never a line of another app's session."""
    at = text.find(f"package={pkg}")
    if at < 0:
        return ""
    lines = text[text.rfind("\n", 0, at) + 1:].splitlines()
    indent = len(lines[0]) - len(lines[0].lstrip())
    block = [lines[0]]
    for line in lines[1:30]:
        if line.strip() and len(line) - len(line.lstrip()) < indent:
            break
        block.append(line)
    return "\n".join(block)


def our_session():
    """The app's block in `dumpsys media_session` (kept in the artifact), or ""."""
    text = adb("shell", "dumpsys", "media_session")
    (out / "media_session.txt").write_text(_safe_redact(text))
    return session_block(text)


def zone_percent(zid):
    return (zone_state(zid).get("volume") or {}).get("percent")


active_zid = None


def _safe_redact(text):
    return (text or "").replace(TOKEN, "[redacted]") if TOKEN else (text or "")


def _zone_brief(z):
    np = z.get("now_playing") or {}
    item = np.get("item") or {}
    err = f",err={z['error']!r}" if z.get("error") else ""
    return (f"{z.get('id')}:{z.get('transport')}(idx={z.get('queue_index')},"
            f"pos={np.get('position_ms')},title={item.get('title')!r}{err})")


def diagnose(what, zid=None):
    """Capture the screen, media-controls logcat, zone state, and node event-stream state into
    artifacts (ui-/media-/zones-/events-<what>), returning a redacted one-line summary."""
    zid = zid or active_zid
    try:
        (out / f"ui-{what}.txt").write_text(_safe_redact("\n".join(ui_nodes(evidence=True))))
    except Exception as e:  # noqa: BLE001
        (out / f"ui-{what}.txt").write_text(_safe_redact(f"(ui_nodes failed: {e})"))

    pz, foc, lines, sess = None, "unknown", [], []
    try:
        lc = logcat()
        pz = page_zone()
        lines = [l for l in lc.splitlines() if any(k in l for k in ("media controls", "message port", "player service"))]
    except Exception as e:  # noqa: BLE001
        lines = [f"(logcat diagnose failed: {e})"]
    try:
        _, foc = focus_now()
    except Exception as e:  # noqa: BLE001
        foc = f"(focus failed: {e})"
    try:
        sess = [l.strip() for l in our_session().splitlines()
                if any(k in l for k in ("package=", "active=", "state=", "metadata", "volumeType="))]
    except Exception as e:  # noqa: BLE001
        sess = [f"(media_session failed: {e})"]
    (out / f"media-{what}.txt").write_text(_safe_redact(
        "\n".join([f"page_zone={pz}", f"focus={foc}", *lines[-80:], *sess[-20:]])))

    zone_summary = "unavailable"
    try:
        zones = api("GET", "/v1/zones", timeout=5)
        one = zone_state(zid, timeout=5) if zid and not any(z.get("id") == zid for z in zones) else None
        (out / f"zones-{what}.json").write_text(_safe_redact(json.dumps({"zid": zid, "zone": one, "zones": zones}, indent=2)))
        shown = list(zones) + ([one] if one else [])
        zone_summary = ", ".join(_zone_brief(z) for z in shown) or "none"
    except Exception as e:  # noqa: BLE001
        (out / f"zones-{what}.json").write_text(_safe_redact(json.dumps({"zid": zid, "error": str(e)}, indent=2)))
        zone_summary = f"error:{e}"

    ev_summary = "none"
    try:
        log_path = out / "node.log"
        node_lines = _safe_redact(log_path.read_text(errors="replace")).splitlines() if log_path.is_file() else []
        ev_lines = [l for l in node_lines if "event stream" in l or "pm_api::events" in l]
        kept = [l for l in node_lines if any(k in l for k in ("event stream", "pm_api::events", "ERROR", "WARN"))]
        (out / f"events-{what}.txt").write_text("\n".join((kept or node_lines)[-80:]))
        if ev_lines:
            ev_summary = f"{len(ev_lines)} ({ev_lines[-1].strip()[-80:]})"
    except Exception as e:  # noqa: BLE001
        (out / f"events-{what}.txt").write_text(_safe_redact(f"(events diagnose failed: {e})"))
        ev_summary = f"error:{e}"

    summary = _safe_redact(f"page_zone={pz or 'unknown'}; focus={foc}; zones=[{zone_summary}]; events={ev_summary}")
    log(f"diagnose({what}): {summary}")
    return summary


def open_picker():
    """Open the page's zone picker. The phone layout (under 600 px, as on the emulator) has no zone
    button on the bar: there Now playing's zone chip ("…: choose another zone") opens the same
    picker, so the mini player opens Now playing first. Returns whether Now playing was opened."""
    bar = find(lambda n: "choose where to play" in n)
    if bar and center(bar) != (0, 0):
        tap(lambda n: "choose where to play" in n, "the zone button")
        return False
    opened = False
    if not find(lambda n: "choose another zone" in n):
        tap_mini_player()
        opened = True
    tap(lambda n: "choose another zone" in n, "Now playing's zone")
    return opened


# (the bar's own name is "Now playing" with nothing on and "Now playing: <song>" with a song)
MINI_PLAYER = ('"Now playing"', '"Now playing: ', "Open Now playing", '"Nothing playing"', '"Stopped"')
mini_player_at = []


def tap_mini_player():
    """Open Now playing from the mini player: its cover ("Open Now playing") or the bar itself
    ("Now playing: <song>") while a song is on, else the bar ("Now playing") or its "Nothing
    playing" line. The lowest match on the screen is the bar (Home can say "Nothing playing" too).
    When the screen's dump names none of them (an emulator's WebView can hand out an old tree) the
    bar is tapped where it was found before, and the log says what the dump named; the step after
    it (Now playing's zone) still fails if Now playing did not open."""
    seen = []

    def lowest():
        seen[:] = ui_nodes()
        hits = [n for n in seen if any(k in n for k in MINI_PLAYER) and "Close Now playing" not in n and center(n) != (0, 0)]
        return max(hits, key=lambda n: center(n)[1]) if hits else None
    try:
        x, y = center(until("the mini player", lowest, timeout=45 if mini_player_at else 90, every=1))
        mini_player_at[:] = [x, y]
    except RuntimeError as e:
        named = [m.group(1) or m.group(2) for m in (re.search(r'content-desc="([^"]+)"|text="([^"]+)"', n) for n in seen) if m][-20:]
        summary = diagnose("mini-player")
        if not mini_player_at:
            raise RuntimeError(f"{e}; {summary}; the screen's dump named: {_safe_redact(str(named))}") from None
        x, y = mini_player_at
        log(f"the mini player was not named in the screen's dump (it named: {_safe_redact(str(named))}; {summary}); tapping where it was")
    adb("shell", "input", "tap", str(x), str(y))
    log(f"tapped the mini player at {x},{y}")
    time.sleep(1)


def close_now_playing():
    node = find(lambda n: "Close Now playing" in n)
    if node and center(node) != (0, 0):
        x, y = center(node)
        adb("shell", "input", "tap", str(x), str(y))
        log("closed Now playing")
        time.sleep(1)


# The page-driven checks (the network zone's volume keys, the in-app player, offline) choose zones
# in the page's zone picker, found through the WebView's accessibility dump. The API 30, 33 and 34
# emulator images have old WebViews that are never updated: there the dump keeps showing the screen
# from before Now playing or the picker opened (release run 43114938557: "timed out waiting for
# Now playing's zone" on 33 and 34, the picker never listed on 30), so those checks run on API 35+
# (android.yml's phone-as-zone, release.yml's API 35). Phones get WebView updates from Play.
page_picker = True
PAGE_PICKER_NOTE = "this emulator's WebView is too old for the page's zone picker in the accessibility dump (API 35+ checks it)"


def pick(name, what):
    """Choose a zone in the page's picker. The WebView's accessibility dump can lag behind
    the screen: the picker is closed and opened again (three tries) before giving up."""
    opened = False
    for attempt in range(3):
        opened = open_picker() or opened
        end = time.time() + 20
        while time.time() < end:
            # (not the zone buttons themselves: their labels name the zone the page is on)
            node = next((n for n in ui_nodes() if name in n and "choose another zone" not in n and "choose where to play" not in n), None)
            if node:
                x, y = center(node)
                if (x, y) != (0, 0):
                    # Only once the row holds still: the picker draws itself again when the
                    # node's output list comes in (once after a start), and its rows move by a
                    # row's height; a tap made from the dump before that lands on the row that
                    # moved under it (release runs for e8bf0df3 and 81e7f293, API 35: Null output)
                    time.sleep(1)
                    again = next((n for n in ui_nodes() if name in n and "choose another zone" not in n and "choose where to play" not in n), None)
                    if not again or center(again) != (x, y):
                        continue
                    adb("shell", "input", "tap", str(x), str(y))
                    log(f"tapped {what} at {x},{y}")
                    if opened:
                        time.sleep(1)
                        close_now_playing()
                    return
                adb("shell", "input", "swipe", "500", "1400", "500", "700", "300")
            time.sleep(2)
        log(f"{what} not in the screen's dump (try {attempt + 1}): the picker again")
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        time.sleep(2)
    summary = diagnose("picker")
    raise RuntimeError(f"timed out waiting for {what} ({summary})")


def app_in_front(displays, pkg=PKG):
    """(True, why) when the focused window in `dumpsys window displays` is the app's own (on every
    display that names one). The app's "Application Not Responding: <package>" window is not."""
    said = [s.strip() for s in re.findall(r"\bmCurrentFocus=([^\n]*)", displays)]
    held = [s for s in said if s != "null"]
    if not held:
        return False, "no window has the focus"
    other = next((s for s in held if f" {pkg}/" not in s), None)
    return (False, f"the focus is on {other}") if other else (True, f"the app has the focus ({held[0]})")


def focus_now():
    """app_in_front() of the screen as it is. Only the `displays` part: up to Android 14 the whole
    `dumpsys window` starts with the state saved at the last "isn't responding", its focus included."""
    return app_in_front(adb("shell", "dumpsys", "window", "displays"))


def press_volume_up():
    """KEYCODE_VOLUME_UP, once, with the app in front. Android gives a volume key to the focused window:
    with a system dialog over the app the key never reached the zone the page controls (runs
    51224913018, 51277740720). A dialog is answered first; the key is never sent a second time, so a
    press that does nothing, or two steps, still fails."""
    last = "not looked at"

    def in_front():
        nonlocal last
        ok, last = focus_now()
        if not ok:
            ui_nodes()
        return ok

    try:
        until("the app in front for the volume key", in_front, timeout=60)
    except RuntimeError as e:
        raise RuntimeError(f"{e}; {last}") from None
    adb("shell", "input", "keyevent", "KEYCODE_VOLUME_UP")


def media_controls(zid, track):
    """The system's media controls while the phone's zone plays (see the module's doc)."""
    global active_zid
    active_zid = zid
    title = track.get("title") or ""
    def playing():
        s = our_session()
        on = re.search(r"state=PlaybackState \{state=(?:3\b|PLAYING)", s)
        return s if ("active=true" in s and on and (not title or title in s)) else None
    s = until("the app's media session, active and playing, with the track's title", playing, timeout=30)
    log("media session: " + " | ".join(l.strip() for l in s.splitlines() if "state=" in l or "metadata" in l or "active=" in l))

    # One volume: Android's media volume is the zone's. Paused meanwhile: one step up from 0 can
    # be more than 5 % on a phone with few steps, so nothing plays while it is above 0
    api("POST", f"/v1/zones/{zid}/transport", {"action": "pause"})
    until("the zone paused", lambda: zone_state(zid).get("transport") == "paused", timeout=15)
    _, top = set_stream_music(0)
    until("the zone's level at 0 %", lambda: zone_percent(zid) == 0, timeout=20)
    press_volume_up()
    until("KEYCODE_VOLUME_UP: Android's media volume one step up", lambda: (stream_music() or (None,))[0] == 1, timeout=10)
    want = percent_of(1, top)
    until(f"the zone's level read back at {want} %", lambda: zone_percent(zid) == want, timeout=20)
    log(f"volume key: Android's media volume 1 of {top}, the zone reads {want} %")
    api("POST", f"/v1/zones/{zid}/volume", {"volume": {"percent": 0}})
    until("the node's set: Android's media volume back at 0", lambda: (stream_music() or (None,))[0] == 0, timeout=15)
    log("the zone's volume set from the node moves Android's media volume")
    api("POST", f"/v1/zones/{zid}/transport", {"action": "play"})
    until("the zone playing again (at 0)", lambda: zone_state(zid).get("transport") == "playing", timeout=15)

    # The notification and the lock screen (Android 13+: notifications were refused above, as a
    # cautious owner would; allowed now so the media notification shows)
    adb("shell", "pm", "grant", PKG, "android.permission.POST_NOTIFICATIONS", check=False)
    time.sleep(2)
    adb("shell", "cmd", "statusbar", "expand-notifications", check=False)
    time.sleep(3)
    shot("6-media-notification")
    adb("shell", "cmd", "statusbar", "collapse", check=False)
    lock_screen(title)

    # A media button: the node's queue moves on and stays playing
    at = zone_state(zid).get("queue_index") or 0
    adb("shell", "input", "keyevent", "KEYCODE_MEDIA_NEXT")
    def playing_next():
        z = zone_state(zid)
        return z if z.get("queue_index") == at + 1 and z.get("transport") == "playing" else None
    try:
        until("KEYCODE_MEDIA_NEXT: the node's queue moves on", lambda: (zone_state(zid).get("queue_index") or 0) == at + 1, timeout=20)
        z_next = until("KEYCODE_MEDIA_NEXT: the next song is playing", playing_next, timeout=15)
    except AppNotResponding:
        diagnose("after-next", zid)
        raise
    except RuntimeError as e:
        summary = diagnose("after-next", zid)
        raise RuntimeError(f"zone {zid} was not playing after KEYCODE_MEDIA_NEXT: {e} ({summary})") from None
    np_next = z_next.get("now_playing") or {}
    log(f"KEYCODE_MEDIA_NEXT reached the node (transport={z_next.get('transport')}, index={z_next.get('queue_index')}, "
        f"pos={np_next.get('position_ms')}, title={(np_next.get('item') or {}).get('title')!r})")

    # A network zone chosen in the page: the volume keys are its own volume
    if not page_picker:
        log(f"network zone volume keys not checked here: {PAGE_PICKER_NOTE}")
        return
    nz = next((z for z in api("GET", "/v1/zones") if z["output"] == "null:percent"), None)
    assert nz, "no zone on the null output with a percent volume (PM_DEV_OUTPUTS)"
    api("POST", f"/v1/zones/{nz['id']}/volume", {"volume": {"percent": 3}})
    api("POST", f"/v1/zones/{nz['id']}/queue", {"track_ids": [track["id"]], "replace": True, "play": False})
    pick("Null output (% volume)", "the null output's zone")
    def remote():
        s = our_session()
        # Android 11 prints the type as a number, 15 by name
        return s if re.search(r"volumeType=(?:2\b|REMOTE)", s) else None
    try:
        until("the session on the network zone, with its own volume (remote)", remote, timeout=20)
    except (RuntimeError, AppNotResponding):
        diagnose("network-zone")
        raise
    before = stream_music()
    press_volume_up()
    try:
        until("KEYCODE_VOLUME_UP: the network zone at 4 %", lambda: zone_percent(nz["id"]) == 4, timeout=20)
    except RuntimeError as e:
        raise RuntimeError(f"{e}: it is at {zone_percent(nz['id'])} %, Android's media volume {before} -> {stream_music()}, "
                           f"{focus_now()[1]}") from None
    assert stream_music() == before, f"Android's media volume moved too: {before} -> {stream_music()}"
    log("volume key on the network zone: its own volume 3 -> 4 %, Android's media volume untouched")
    shot("8-network-zone")
    # Back to the phone's zone in the page
    pick(zone_state(zid)["name"][:20], "the phone's zone")


# The lock screen. Its screenshot counts only with the keyguard showing (not covered by an app, not
# dreaming) on an awake screen, with the track on it: a sleep and a wake alone once gave the app's
# own page under that name (#329's first 7-lock-screen.png). The decision is in pure functions, tried
# offline by --self-test on synthetic dumps.
#
# The keyguard's flags as `dumpsys window policy` prints them across Android versions:
# KeyguardServiceDelegate's `showing=` / `occluded=` / `dreaming=` lines, its KeyguardStateMonitor's
# `mIsShowing=`, older PhoneWindowManager's `mShowingLockscreen=` / `mDreamingLockscreen=` /
# `mKeyguardOccluded=`, and `isKeyguardShowing=` / `mKeyguardShowing=`. No known flag at all, or
# flags that disagree, is not a lock screen.
KEYGUARD_SHOWING = ("showing", "mIsShowing", "mShowingLockscreen", "isKeyguardShowing", "mKeyguardShowing")
# True on any of these: something is over the keyguard (an activity shown when locked, a dream)
KEYGUARD_COVERED = ("occluded", "dreaming", "mKeyguardOccluded", "mDreamingLockscreen")
KEYGUARD_NAMED = re.compile(r"\b(mIsShowing|mShowingLockscreen|isKeyguardShowing|mKeyguardShowing|mKeyguardOccluded|mDreamingLockscreen)=(true|false)\b")
SYSTEMUI = "com.android.systemui"


def keyguard_flags(policy):
    """[(flag, bool)] for every known keyguard flag in `dumpsys window policy`. The bare `showing=`,
    `occluded=` and `dreaming=` are read only in the KeyguardServiceDelegate block (the lines
    indented under its heading), not anywhere else they may appear."""
    flags = []
    m = re.search(r"^([ \t]*)KeyguardServiceDelegate[^\n]*\n((?:\1[ \t]+[^\n]*(?:\n|$))*)", policy, re.M)
    if m:
        for name, v in re.findall(r"^[ \t]*(showing|occluded|dreaming)=(true|false)[ \t]*$", m.group(2), re.M):
            flags.append((name, v == "true"))
    flags += [(name, v == "true") for name, v in KEYGUARD_NAMED.findall(policy)]
    return flags


def keyguard_state(policy):
    """("showing" | "hidden" | "covered" | "unknown" | "conflict", why) from `dumpsys window policy`."""
    flags = keyguard_flags(policy)
    shows = [(n, v) for n, v in flags if n in KEYGUARD_SHOWING]
    covered = [n for n, v in flags if n in KEYGUARD_COVERED and v]
    said = ", ".join(f"{n}={str(v).lower()}" for n, v in flags)
    if not shows:
        return "unknown", f"no known keyguard flag in dumpsys window policy ({said or 'none at all'})"
    if all(v for _, v in shows):
        if covered:
            return "covered", f"the keyguard is covered ({said})"
        return "showing", f"keyguard showing ({said})"
    if not any(v for _, v in shows):
        return "hidden", f"no keyguard ({said})"
    return "conflict", f"the keyguard flags disagree ({said})"


def screen_awake(power):
    """(True, why) when `dumpsys power` says the screen is awake (mWakefulness=Awake)."""
    m = re.search(r"\bmWakefulness=(\w+)", power)
    if not m:
        return False, "no mWakefulness in dumpsys power"
    return m.group(1) == "Awake", f"mWakefulness={m.group(1)}"


def media_on_lock_screen(xml, title, pkg=PKG):
    """(True, why) when the screen's uiautomator dump is System UI's with the track's title on it
    (the lock screen's media player or the media notification) and none of the app's own nodes."""
    nodes = re.findall(r"<node [^>]*>", xml)
    if not nodes:
        return False, "no nodes in the screen's dump"
    if not title:
        return False, "no track title to look for on the lock screen"
    ours = [n for n in nodes if f'package="{pkg}"' in n]
    if ours:
        return False, f"the app is on screen ({len(ours)} of its nodes), not the lock screen"
    want = title.casefold()
    for n in nodes:
        if f'package="{SYSTEMUI}"' not in n:
            continue
        for attr in re.findall(r'\s(?:text|content-desc)="([^"]*)"', n):
            if want in html.unescape(attr).casefold():
                return True, f"the track's title {title!r} in System UI's node {html.unescape(attr)!r}"
    return False, f"the track's title {title!r} is not on the screen in System UI's nodes"


# `uiautomator dump` waits for the screen to go idle and gives up ("ERROR: could not get idle
# state.", AOSP DumpCommand) while System UI keeps sending accessibility events: on the lock screen
# the playing track's progress bar does so all the time, so the dump of a lock screen with music on
# it can be empty on some images (API 35's). Only then the lock screen is read from what Android
# says instead: the focused window is System UI's lock-screen window (from Android 11 the keyguard
# is drawn in NotificationShade, which takes the focus while the keyguard shows), and the app's media
# session, active and playing with the track's title, is what that window's media player shows.
DUMP_UNAVAILABLE = re.compile(r"could not get idle state|null root node", re.I)
LOCK_WINDOW = re.compile(r"Window\{[^}\n]*\sNotificationShade\}")


def lock_window(focus, pkg=PKG):
    """(True, why) when `dumpsys window`'s mCurrentFocus is System UI's lock-screen window. Every
    mCurrentFocus line must be (one per display): one on the app, or on anything else, is not."""
    said = [s.strip() for s in re.findall(r"\bmCurrentFocus=([^\n]*)", focus)]
    if not said:
        return False, "no mCurrentFocus in dumpsys window"
    for s in said:
        if pkg in s:
            return False, f"the app holds the focus ({s})"
        if not LOCK_WINDOW.fullmatch(s):
            return False, f"the focus is not System UI's lock-screen window ({s})"
    return True, f"System UI's lock-screen window has the focus ({said[0]})"


def media_session_playing(session, title):
    """(True, why) when the app's block in `dumpsys media_session` is active and playing the track."""
    if not session:
        return False, "the app has no media session"
    if not title:
        return False, "no track title to look for in the media session"
    if "active=true" not in session:
        return False, "the app's media session is not active"
    if not re.search(r"state=PlaybackState \{state=(?:3\b|PLAYING)", session):
        return False, "the app's media session is not playing"
    if title.casefold() not in session.casefold():
        return False, f"the track's title {title!r} is not in the app's media session"
    return True, f"the app's media session is active and playing {title!r}"


def lock_screen_verdict(policy, power, xml, title, pkg=PKG, dump_said="", focus="", session=""):
    """(True, why) only for an awake screen whose keyguard shows, uncovered, with the track on it:
    in the uiautomator dump, or, only when uiautomator says it could not dump the screen, with
    System UI's lock-screen window focused and the app's session playing the track."""
    awake, why_awake = screen_awake(power)
    if not awake:
        return False, f"the screen is not awake ({why_awake})"
    state, why_kg = keyguard_state(policy)
    if state != "showing":
        return False, why_kg
    media, why_media = media_on_lock_screen(xml, title, pkg)
    if media:
        return True, f"{why_awake}; {why_kg}; {why_media}"
    if re.search(r"<node ", xml) or not DUMP_UNAVAILABLE.search(dump_said):
        return False, f"{why_kg}, but {why_media}" + (f" (uiautomator: {dump_said.strip()})" if dump_said.strip() else "")
    window, why_window = lock_window(focus, pkg)
    if not window:
        return False, f"{why_kg}, uiautomator could not dump the screen ({dump_said.strip()}), and {why_window}"
    playing, why_playing = media_session_playing(session, title)
    if not playing:
        return False, f"{why_kg}, uiautomator could not dump the screen ({dump_said.strip()}), and {why_playing}"
    return True, f"{why_awake}; {why_kg}; uiautomator could not dump the screen ({dump_said.strip()}); {why_window}; {why_playing}"


def screen_dumps():
    """`dumpsys window policy`, `dumpsys power`, the screen's uiautomator dump and what uiautomator
    said, the focused window and the app's media session, kept in the artifact (keyguard-policy.txt,
    keyguard-power.txt, ui-lock-screen.xml.txt, ui-lock-screen-dump.txt, window-focus.txt,
    media_session.txt). A dump from an earlier try is removed first, never read again."""
    policy = adb("shell", "dumpsys", "window", "policy")
    power = adb("shell", "dumpsys", "power")
    (out / "keyguard-policy.txt").write_text(policy)
    (out / "keyguard-power.txt").write_text(power)
    xml, dump_said, focus, session = "", "", "", ""
    if screen_awake(power)[0]:
        adb("shell", "rm", "-f", "/sdcard/lock.xml", check=False)
        r = subprocess.run(["adb", "shell", "uiautomator", "dump", "/sdcard/lock.xml"], capture_output=True, text=True, timeout=120)
        dump_said = f"{r.stdout}{r.stderr}".strip() or f"exit {r.returncode}, nothing said"
        xml = adb("exec-out", "cat", "/sdcard/lock.xml", check=False)
        (out / "ui-lock-screen.xml.txt").write_text(xml)
        (out / "ui-lock-screen-dump.txt").write_text(dump_said + "\n")
        focus = "\n".join(l.strip() for l in adb("shell", "dumpsys", "window").splitlines() if "mCurrentFocus=" in l or "mFocusedApp=" in l)
        (out / "window-focus.txt").write_text(focus + "\n")
        session = our_session()
    return policy, power, xml, dump_said, focus, session


def lock_screen_now(title):
    """The lock-screen verdict on the screen as it is now (see lock_screen_verdict)."""
    policy, power, xml, dump_said, focus, session = screen_dumps()
    return lock_screen_verdict(policy, power, xml, title, dump_said=dump_said, focus=focus, session=session)


def lock_screen(title):
    """The lock screen with the track on it, screenshot 7-lock-screen, then unlocked again. The
    emulator's keyguard is enabled for it when `locksettings` says it is disabled (an insecure
    keyguard, no credential), and disabled again after. Fails when no such lock screen shows."""
    said = adb("shell", "locksettings", "get-disabled", check=False).strip()
    enabled_here = said == "true"
    if enabled_here:
        adb("shell", "locksettings", "set-disabled", "false")
        log("the emulator's keyguard was disabled (locksettings get-disabled: true): enabled for the lock screen")
    elif said != "false":
        log(f"locksettings get-disabled said {said!r}: the keyguard left as it is")
    done = False
    try:
        last = "not looked at"
        for attempt in (1, 2):
            adb("shell", "input", "keyevent", "KEYCODE_SLEEP", check=False)
            try:
                until("the screen off", lambda: not screen_awake(adb("shell", "dumpsys", "power"))[0], timeout=15)
            except RuntimeError as e:
                log(f"{e} (try {attempt})")
            time.sleep(1)
            adb("shell", "input", "keyevent", "KEYCODE_WAKEUP", check=False)

            def ready():
                nonlocal last
                ok, last = lock_screen_now(title)
                return ok

            try:
                until("the lock screen with the track on it", ready, timeout=30, every=2)
                break
            except RuntimeError:
                log(f"no lock screen with the track (try {attempt}): {last}")
        else:
            raise AssertionError(f"no lock screen with the track on it after sleep and wake (locksettings get-disabled: "
                                 f"{said!r}): {last}; see keyguard-policy.txt, keyguard-power.txt, ui-lock-screen.xml.txt, "
                                 f"ui-lock-screen-dump.txt, window-focus.txt, media_session.txt")
        shot("7-lock-screen")
        ok, why = lock_screen_now(title)
        assert ok, f"the lock screen went while its screenshot was taken: {why}"
        log(f"lock screen: {why}")
        done = True
    finally:
        try:
            unlock()
        except Exception as e:  # noqa: BLE001 (the lock screen's own failure is the one reported)
            if done:
                raise
            log(f"unlocking after the failure: {e}")
        finally:
            if enabled_here:
                adb("shell", "locksettings", "set-disabled", "true", check=False)
                log("the emulator's keyguard disabled again (as it was)")


def unlock():
    """The keyguard dismissed (no credential is set) and the app in front again, as before the lock."""
    steps = [("wm", "dismiss-keyguard"), ("input", "keyevent", "82"), ("input", "swipe", "500", "1700", "500", "400", "300")]
    n = [0]

    def gone():
        state, _ = keyguard_state(adb("shell", "dumpsys", "window", "policy"))
        if state == "hidden":
            return True
        adb("shell", "input", "keyevent", "KEYCODE_WAKEUP", check=False)
        adb("shell", *steps[n[0] % len(steps)], check=False)
        n[0] += 1
        return False

    try:
        until("the keyguard dismissed", gone, timeout=30, every=2)
    except RuntimeError:
        raise AssertionError(f"the keyguard does not go away: {keyguard_state(adb('shell', 'dumpsys', 'window', 'policy'))[1]}") from None
    adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
    log("unlocked: the keyguard dismissed, the app in front again")


def position(zid):
    z = zone_state(zid)
    if z.get("error"):
        raise RuntimeError(f"zone error: {z['error']}")
    np = z.get("now_playing") or {}
    return z.get("transport"), np.get("position_ms")


def rate_over(zid, seconds):
    t0, (_, p0) = time.time(), position(zid)
    time.sleep(seconds)
    t1, (tr, p1) = time.time(), position(zid)
    if p0 is None or p1 is None:
        raise RuntimeError(f"no position (transport {tr})")
    rate = (p1 - p0) / 1000 / (t1 - t0)
    log(f"position {p0} -> {p1} ms over {t1 - t0:.1f} s: {rate:.2f}x real time ({tr})")
    return rate, tr


# The app's own player in logcat (src/native.rs): a transition, and where it is every 5 s
NATIVE = re.compile(r"the app's own player: (\w+) (\S*)(.*)")
NATIVE_AT = re.compile(r"^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+).*the app's own player at position_ms=(\d+)", re.M)


def native_pace(after=0):
    """Real-time rate of the app's own player from its logged positions (logcat's own clock), and
    how many were logged; only lines past offset `after` of the log."""
    pts = []
    for m in NATIVE_AT.finditer(logcat()[after:]):
        t = time.mktime(time.strptime("2000-" + m.group(1).split(".")[0], "%Y-%m-%d %H:%M:%S")) + float("0." + m.group(1).split(".")[1])
        pts.append((t, int(m.group(2))))
    if len(pts) < 3 or pts[-1][0] - pts[0][0] < 9:
        return None, len(pts)
    return (pts[-1][1] - pts[0][1]) / 1000 / (pts[-1][0] - pts[0][0]), len(pts)


def page_zone(since=0):
    """The zone the page last said it controls (its media-controls log line), or None. Only what
    the page said since its last start counts (its message port set up again): a line from
    before a crash or a restart is about a page that is gone."""
    text = logcat()[since:]
    start = text.rfind("the page's message port is set up")
    said = re.findall(r"the page controls this zone zone=(\S+)", text[start:] if start >= 0 else text)
    return said[-1] if said else None


def to_this_phone(what):
    """The page on "This phone": nothing to do when it says it is on it already; else picked in
    the picker, and the page must then say it is on it. A tap that put the page on another zone
    (the picker's rows moved under it) or on no zone at all is tried again once; the page never
    stays on the wrong zone unnoticed (it played the downloaded song on Null output, release run
    43603272503)."""
    # (a page just started says its zone a few seconds after its message port is set up)
    try:
        if until("the page saying its zone", page_zone, timeout=20) == "browser":
            return
    except RuntimeError:
        pass
    zone = None
    for attempt in (1, 2):
        mark = len(logcat())
        # (the row's text starts with the name; "Playing on This phone: …" and "Move here: This phone" don't)
        try:
            pick('="This phone', "the page's “This phone”")
        except AppNotResponding:
            diagnose(what)
            raise
        try:
            zone = until("the page on a zone", lambda: page_zone(mark), timeout=20)
        except RuntimeError:
            zone = None
        if zone == "browser":
            return
        log(f"the tap put the page on {zone or 'no new zone'}, not “This phone” (try {attempt})")
    diagnose(what)
    raise RuntimeError(f"the page went to {zone or 'no new zone'}, not “This phone”")


def in_app_player(address, track):
    """The page's "This phone", played by the app itself (see the module's doc)."""
    adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
    time.sleep(3)
    # Shuffle plays on the page's zone: "This phone" chosen in the picker first (the media-controls
    # checks before leave the page on the phone's zone on the node, where Shuffle would play)
    to_this_phone("this-phone")
    start = len(logcat())
    try:
        tap(lambda n: "Shuffle my music" in n, "“Shuffle my music”")
    except RuntimeError:
        tap(lambda n: 'text="Library"' in n or 'content-desc="Library"' in n, "Library")
        tap(lambda n: 'text="Songs"' in n or 'content-desc="Songs"' in n, "Songs")
        tap(lambda n: re.search(r'(text|content-desc)="[Tt]one', n), "the song")
    def started():
        for m in NATIVE.finditer(logcat()[start:]):
            if m.group(1) == "playing":
                return m
        return None
    m = until("the app's own player playing the song", started, timeout=60)
    log(f"the app's own player: {m.group(0).strip()}")
    assert m.group(2).startswith("/v1/library/tracks/"), f"it plays the node's file: {m.group(2)}"
    assert "path " in m.group(3), f"it says the path: {m.group(3)}"
    assert "token" not in m.group(0), "the log line carries no token"
    def native_session(playing):
        s = our_session()
        state = r"(?:3\b|PLAYING)" if playing else r"(?:2\b|PAUSED)"
        if "active=true" in s and re.search(r"state=PlaybackState \{state=" + state, s):
            return s
        return None
    def native_session_moving():
        s = native_session(True)
        return s if s and re.search(r"position=[1-9][0-9]*", s) else None
    session = until("native playback in the single framework MediaSession", native_session_moving, timeout=30)
    assert re.search(r"position=[1-9][0-9]*", session), f"native session has no position: {session}"
    (out / "native-media-session-playing.txt").write_text(session)
    shot("6-in-app-player")
    rate, n = until("the app's own player's pace", lambda: native_pace(start)[0] and native_pace(start), timeout=60, every=5)
    log(f"the app's own player: {rate:.2f}x real time over {n} logged positions")
    assert 0.8 < rate < 1.2, f"in the app: {rate:.2f}x"
    # Not the WebView: the page's <audio> has no source while the app plays
    phone = next((z for z in api("GET", "/v1/zones") if z["output"].startswith(f"net:{address}/")), None)
    assert phone is None or phone.get("transport") != "playing", "the node's zone on the phone plays too"
    # In the background, the screen off
    adb("shell", "input", "keyevent", "3")
    adb("shell", "input", "keyevent", "KEYCODE_SLEEP", check=False)
    away = len(logcat())
    time.sleep(25)
    rate, n = native_pace(away)
    adb("shell", "input", "keyevent", "KEYCODE_WAKEUP", check=False)
    adb("shell", "wm", "dismiss-keyguard", check=False)
    assert rate is not None and 0.8 < rate < 1.2, f"in the background, screen off: {rate} over {n} positions"
    log(f"the app's own player in the background, screen off: {rate:.2f}x real time")
    # These buttons must reach the engine with the WebView in the background, and the same
    # session must follow the real engine state. No second player or node-zone transport.
    adb("shell", "input", "keyevent", "KEYCODE_MEDIA_PAUSE")
    session = until("background native session paused", lambda: native_session(False), timeout=15)
    (out / "native-media-session-paused.txt").write_text(session)
    adb("shell", "input", "keyevent", "KEYCODE_MEDIA_PLAY")
    session = until("background native session resumed", lambda: native_session(True), timeout=15)
    (out / "native-media-session-resumed.txt").write_text(session)
    log("native session pause/play works in background; original pace/handover assertions retained")
    # One stream per output: the node plays its zone on the phone, the app's player pauses
    if phone:
        mark = len(logcat())
        api("POST", f"/v1/zones/{phone['id']}/queue", {"track_ids": [track["id"]], "replace": True, "play": True})
        until("the node's zone playing on the phone", lambda: position(phone["id"])[1], timeout=30)
        def paused():
            return next((m for m in NATIVE.finditer(logcat()[mark:]) if m.group(1) == "paused"), None)
        m = until("the app's own player paused for the node's zone", paused, timeout=30)
        log(f"handed over: {m.group(0).strip()}")
        rate, tr = rate_over(phone["id"], 8)
        assert tr == "playing" and 0.8 < rate < 1.2, f"the node's zone after the handover: {rate:.2f}x ({tr})"
        api("POST", f"/v1/zones/{phone['id']}/transport", {"action": "stop"})
    adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")


def offline_playback(node, track):
    """A song downloaded in the app plays with no network and no node (see the module's doc)."""
    adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
    time.sleep(3)
    # On "This phone": a row's play button (Play from here) plays on the page's zone, and the UI tour before (Play to)
    # may leave the page on the phone's zone on the node
    to_this_phone("this-phone-offline")
    mark = len(logcat())
    tap(lambda n: 'text="Library"' in n or 'content-desc="Library"' in n, "Library")
    tap(lambda n: 'text="Songs"' in n or 'content-desc="Songs"' in n, "Songs")
    # The song row's buttons are named after their song (app.js rowWords)
    title = track.get("title") or "this song"
    tap(named(f"More for {title}"), "the song's ⋯ menu")
    tap(lambda n: 'text="Download"' in n or 'content-desc="Download"' in n, "Download")
    synced = re.compile(r"offline: synced downloaded=([1-9])")
    until("the song downloaded to the phone", lambda: synced.search(logcat()[mark:]), timeout=120, every=3)
    log("the song is on the phone")
    shot("9-downloaded")
    # Connected, it plays from the phone's copy (no stream: mobile data saved)
    here = len(logcat())
    tap(named(f"Play {title}"), "the song's play button")
    def from_copy():
        return next((m for m in NATIVE.finditer(logcat()[here:]) if m.group(1) == "playing"), None)
    m = until("the downloaded song playing while connected", from_copy, timeout=60)
    assert "from this device" in m.group(0), f"connected, it streams instead of the copy: {m.group(0)}"
    log(f"connected: {m.group(0).strip()}")
    # No network, and no node
    adb("shell", "cmd", "connectivity", "airplane-mode", "enable", check=False)
    try:
        on = adb("shell", "settings", "get", "global", "airplane_mode_on", check=False).strip()
        assert on == "1", f"airplane mode did not turn on ({on!r})"
        node.terminate()
        node.wait(timeout=30)
        log("airplane mode on, the node stopped")
        adb("shell", "am", "force-stop", PKG)
        fresh_logcat()
        adb("logcat", "-c")
        adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
        # The connect page finds the node out of reach and opens what the phone keeps
        tap(lambda n: 'text="Shuffle"' in n or 'content-desc="Shuffle"' in n, "Downloads' Shuffle")
        def playing():
            return next((m for m in NATIVE.finditer(logcat()) if m.group(1) == "playing"), None)
        m = until("the app's own player playing the kept song", playing, timeout=60)
        log(f"offline: {m.group(0).strip()}")
        assert m.group(2).startswith("/v1/library/tracks/"), f"the kept song: {m.group(2)}"
        assert "from this device" in m.group(0), f"offline, not from the phone's copy: {m.group(0)}"
        rate, n = until("its pace", lambda: native_pace(0)[0] and native_pace(0), timeout=60, every=5)
        assert 0.8 < rate < 1.2, f"offline: {rate:.2f}x"
        log(f"offline: the kept song plays at {rate:.2f}x real time ({n} positions)")
        shot("10-offline")
        # In the background with the screen off, offline too
        adb("shell", "input", "keyevent", "3")
        adb("shell", "input", "keyevent", "KEYCODE_SLEEP", check=False)
        away = len(logcat())
        time.sleep(25)
        rate, n = native_pace(away)
        adb("shell", "input", "keyevent", "KEYCODE_WAKEUP", check=False)
        assert rate is not None and 0.8 < rate < 1.2, f"offline, screen off: {rate} over {n} positions"
        log(f"offline, screen off: {rate:.2f}x real time")
    finally:
        adb("shell", "cmd", "connectivity", "airplane-mode", "disable", check=False)


def page_to_phone_zone(address, track):
    """After the in-app player step: the page on the phone's own zone on the node, its queue empty
    and stopped, as the steps before the in-app player left it (and as on main, where the UI tour
    starts from there). Saved on "This phone" with the shuffled song, the page would show that same
    song after the restart, and the UI tour's check that the mini player changes would see no
    change (the fixture library has one song). The picker lists the phone's zone only while it
    plays, so the page picks it first (the handover just started it) and the node then stops and
    empties it."""
    phone = next((z for z in api("GET", "/v1/zones") if z["output"].startswith(f"net:{address}/")), None)
    if phone is None:
        log("no phone zone on the node: the page stays on “This phone”")
        return
    if api("GET", f"/v1/zones/{phone['id']}").get("transport") != "playing":
        api("POST", f"/v1/zones/{phone['id']}/queue", {"track_ids": [track["id"]], "replace": True, "play": True})
        until("the phone's zone playing (so the picker lists it)", lambda: api("GET", f"/v1/zones/{phone['id']}").get("transport") == "playing", timeout=20)
    mark = len(logcat())
    pick(phone["name"][:20], "the phone's own zone")
    try:
        until("the page on the phone's own zone", lambda: re.search(r"the page controls this zone zone=(?!browser)\S+", logcat()[mark:]), timeout=20)
    except RuntimeError:
        log("the page's zone change was not logged; the tour shows what the mini player says")
    api("POST", f"/v1/zones/{phone['id']}/transport", {"action": "stop"})
    api("DELETE", f"/v1/zones/{phone['id']}/queue")


# The address the app registers: the emulator's own, on the player's usual port
GUEST = "10.0.2.15:7790"
# The host end of `adb forward` to the player: one port per relay, so a second relay never
# re-points the first
FORWARD = 17790
relays = {}


def relay(address):
    """Make `address` (the emulator's, as the app registers it) reach the phone's player: add its
    IP to the runner's loopback, forward a host port to the player's port with adb, and relay
    connections to the address there."""
    if address in relays:
        return
    ip, port = address.rsplit(":", 1)
    host_port = FORWARD + len(relays)
    r = subprocess.run(["sudo", "ip", "addr", "add", f"{ip}/32", "dev", "lo"], capture_output=True, text=True)
    if r.returncode != 0 and "exists" not in r.stderr:
        raise RuntimeError(f"cannot add {ip} to the loopback: {r.stderr.strip()}")
    adb("forward", f"tcp:{host_port}", f"tcp:{port}")
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((ip, int(port)))
    srv.listen(16)

    def pipe(a, b):
        try:
            while True:
                data = a.recv(65536)
                if not data:
                    break
                b.sendall(data)
        except OSError:
            pass
        finally:
            for x in (a, b):
                try:
                    x.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def serve():
        while True:
            c, _ = srv.accept()
            try:
                up = socket.create_connection(("127.0.0.1", host_port), timeout=10)
                up.settimeout(None)
            except OSError:
                c.close()
                continue
            threading.Thread(target=pipe, args=(c, up), daemon=True).start()
            threading.Thread(target=pipe, args=(up, c), daemon=True).start()

    threading.Thread(target=serve, daemon=True).start()
    relays[address] = srv
    log(f"{address} relays to the phone's player (adb forward tcp:{host_port} -> tcp:{port})")


def main():
    (out / "music").mkdir(parents=True, exist_ok=True)
    (out / "data").mkdir(exist_ok=True)
    # Two minutes of a quiet 440 Hz tone, 16-bit 44.1 kHz stereo.
    import math
    import struct

    with wave.open(str(out / "music" / "tone.wav"), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(44100)
        frame = [struct.pack("<hh", v, v) for v in (int(2000 * math.sin(2 * math.pi * 440 * n / 44100)) for n in range(100))]
        w.writeframes(b"".join(frame) * (441 * 120))
    (out / "node.toml").write_text(f"""data_dir = "{out}/data"
[library]
folders = ["{out}/music"]
[api]
listen = "{os.environ.get('PM_TEST_LISTEN', '127.0.0.1:7788')}"
token = "{TOKEN}"
announce = false
[outputs]
discover = false
upnp = false
cast = false
airplay = false
slimproto_port = 0
[remote]
enabled = false
""")
    # The developer outputs (a null output with a percent volume: a network zone for the volume
    # keys), and the volume read back every second
    env = {**os.environ, "PM_DEV_OUTPUTS": "1", "PM_VOLUME_POLL_MS": "1000",
           "RUST_LOG": os.environ.get("RUST_LOG", "info,pm_api::events=debug")}
    node = subprocess.Popen([node_bin, "--config", str(out / "node.toml"), "serve"],
                            stdout=open(out / "node.log", "w"), stderr=subprocess.STDOUT, env=env)
    try:
        run(node)
    finally:
        node.terminate()
        cleanup_node_transport()


def run(node):
    until("the node", lambda: api("GET", "/v1/info"))

    def tracks():
        t = api("GET", "/v1/library/tracks")
        items = t if isinstance(t, list) else t.get("items") or t.get("tracks") or []
        return items

    track = until("the scan", tracks)[0]
    log(f"node up, track {track['id']}")
    # The page lists the developer outputs (the network zone the volume keys are tried on)
    api("PUT", "/v1/node/settings", {"dev_outputs": True})

    sdk = int(adb("shell", "getprop", "ro.build.version.sdk").strip() or 0)
    log(f"Android API {sdk}")
    global page_picker
    page_picker = sdk >= 35
    # Android 13+: nothing granted up front; the notification prompt is refused below
    log(adb("install", "-r", *([] if sdk >= 33 else ["-g"]), apk).strip())
    app_node = prepare_node_transport()
    # Before the app starts: its LAN address reaches its player. Registration must work
    # on the first launch, rather than a force-stop hiding a missing fixture route.
    expected_player = f"{app_node.rsplit(':', 1)[0]}:7790"
    relay(expected_player)
    adb("logcat", "-c")
    lc = subprocess.Popen(["adb", "logcat", "-v", "time", "pubky-music:V", "AndroidRuntime:E", "ActivityManager:I", "*:S"],
                          stdout=open(out / "logcat.txt", "w"), stderr=subprocess.STDOUT)
    try:
        kills_before_form = len(system_kills())
        for attempt in (1, 2, 3):
            try:
                adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
                tap(lambda n: "Connect to a node by address" in n, "“Connect to a node by address”")
                # The address field is the page's first text field (its id and hint differ between WebViews)
                type_into(lambda n: 'resource-id="url"' in n or "EditText" in n, "the address field", app_node)
                # The node's token in the form's token field (a password field shows no text to check)
                type_into(lambda n: 'resource-id="tok"' in n or ("EditText" in n and 'password="true"' in n), "the token field",
                          TOKEN, readable=False)
                if len(system_kills()) > kills_before_form:
                    raise RuntimeError("Android killed the app while filling the connect form")
                break
            except RuntimeError as e:
                kills = system_kills()
                if len(kills) == kills_before_form:
                    raise
                if attempt == 3:
                    raise SystemExit(f"FAIL: Android kept killing the app: {kills[-1]}") from None
                log(f"Android killed the app on the connect form, not a crash ({kills[-1]}); starting it again ({e})")
                kills_before_form = len(kills)
        kills_before_connect = len(system_kills())
        adb("shell", "input", "keyevent", "66")
        shot("1-connecting")
        def node_page():
            nodes = "\n".join(ui_nodes())
            if "Webpage not available" in nodes or "ERR_" in nodes:
                err = re.search(r'text="(net::ERR_[A-Z_]+)"', nodes)
                raise SystemExit(f"FAIL: the app cannot load the node's page ({err.group(1) if err else 'Webpage not available'})")
            return "Now playing" in nodes

        def page_diagnosis():
            """What the app shows, and whether the node still answers the runner."""
            try:
                nodes = "\n".join(ui_nodes(evidence=True)).replace(TOKEN, "[redacted]")
                (out / "connect-failure-ui.txt").write_text(nodes)
                # Keep the error at the bottom of the form, which the old 300-character prefix
                # cut off. The full, redacted accessibility dump is retained in the artifact.
                screen = " / ".join(t for t in re.findall(r'text="([^"]+)"', nodes) if t.strip())[-1000:]
            except Exception as e:  # noqa: BLE001
                screen = f"(no screen: {e})"
            try:
                api("GET", "/v1/info")
                node = "the node answers the runner"
            except Exception as e:  # noqa: BLE001
                node = f"the node does not answer the runner either ({e})"
            return f"on screen: {screen!r}; {node}"

        def wait_page(what, relaunch=True, seen=None):
            """The node's page; with `relaunch`, the app is started again (twice at most) when Android
            kills it, which is the system's doing and not a crash."""
            if seen is None:
                seen = len(system_kills())
            mark = 0
            for attempt in (1, 2, 3):
                def ready():
                    if relaunch and len(system_kills()) > seen:
                        return "killed"
                    return "page" if node_page() else None
                try:
                    got = until(what, ready, timeout=90, every=3)
                except RuntimeError as e:
                    raise RuntimeError(f"{e}; {page_diagnosis()}") from None
                except AppNotResponding as e:
                    raise AppNotResponding(f"{e}; {page_diagnosis()}") from None
                if got == "page":
                    return seen, mark
                kills = system_kills()
                seen = len(kills)
                if attempt == 3:
                    raise SystemExit(f"FAIL: Android kept killing the app: {kills[-1]}")
                log(f"Android killed the app, not a crash ({kills[-1]}); starting it again")
                mark = len(logcat())
                adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")

        seen, mark = wait_page("the node's page in the app", relaunch=True, seen=kills_before_connect)
        log("the node's page is showing in the app")
        check_status_bar()
        shot("2a-light")
        adb("shell", "cmd", "uimode", "night", "yes")  # the bars and the page follow to dark
        time.sleep(3)
        shot("2b-dark")
        adb("shell", "cmd", "uimode", "night", "no")
        for attempt in (1, 2, 3):
            try:
                if attempt > 1:
                    fresh_logcat()
                    adb("logcat", "-c")
                    seen = 0
                    adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
                    seen, mark = wait_page("the node's page after Android killed the app", relaunch=True, seen=0)
                until_alive("the player service", lambda: "player service started" in logcat()[mark:], seen, timeout=90)
                done, address = until_alive("the player's registration", lambda: registered(mark), seen, timeout=60)
                break
            except RuntimeError as e:
                kills = system_kills()
                if len(kills) == seen:
                    raise
                if attempt == 3:
                    raise SystemExit(f"FAIL: Android kept killing the app: {kills[-1]}") from None
                log(f"Android killed the app, not a crash ({kills[-1]}); starting it again ({e})")
        assert address == expected_player, f"player registered {address}, expected the emulator's LAN address {expected_player}"
        assert done, f"the node cannot reach the player at {address} on the first launch"
        log(f"app connected; player registered with the node as {address}; service started")
        shot("2-connected")

        def phone_outputs():
            return [o for o in api("GET", "/v1/outputs") if o["id"].startswith(f"net:{address}/")]

        def play_here():
            outs = until_alive("the phone's outputs on the node", phone_outputs, seen, timeout=30)
            log("phone outputs: " + ", ".join(o["name"] for o in outs))
            want = os.environ.get("PM_TEST_OUTPUT", "Speaker or headphones")
            phone = next((o for o in outs if want.lower() in o["name"].lower()), None)
            assert phone, f"no output named like {want!r}"
            zone = until_alive("the phone's zone",
                               lambda: next((z for z in api("GET", "/v1/zones") if z["output"] == phone["id"]), None),
                               seen)
            zid = zone["id"]
            # Three times: KEYCODE_MEDIA_NEXT has somewhere to go, however long the checks before it take
            api("POST", f"/v1/zones/{zid}/queue", {"track_ids": [track["id"]] * 3, "replace": True, "play": True})
            until_alive("playback", lambda: position(zid)[1], seen, timeout=30)
            z = zone_state(zid)
            np = z["now_playing"]
            log(f"playing on {z['name']}: {np['source_format']} -> {np['output_format']}")

            rate, tr = rate_over(zid, 10)
            assert tr == "playing" and 0.8 < rate < 1.2, f"foreground: {rate:.2f}x ({tr})"
            media_controls(zid, track)

            adb("shell", "input", "keyevent", "3")  # HOME: the app goes to the background
            log("app in the background")
            time.sleep(15)
            rate, tr = rate_over(zid, 15)
            services = adb("shell", "dumpsys", "activity", "services", PKG)
            (out / "services.txt").write_text(services)
            assert "PlayerService" in services and "isForeground=true" in services, "the player service is not in the foreground"
            assert tr == "playing" and 0.8 < rate < 1.2, f"background: {rate:.2f}x ({tr})"
            shot("3-background")
            api("POST", f"/v1/zones/{zid}/transport", {"action": "stop"})

        # Android may kill the app before or while it plays when Play services restarts on the emulator
        # (the WebView depends on its fonts provider): that is the system's doing, not the app's,
        # so the app is started again (twice at most), registers again (a new key) and plays once more
        for attempt in (1, 2, 3):
            try:
                if attempt > 1:
                    fresh_logcat()
                    adb("logcat", "-c")
                    seen = 0
                    adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
                    seen, mark = wait_page("the node's page after Android killed the app", relaunch=True, seen=0)
                    done, address = until_alive("the player's registration", lambda: registered(mark), seen, timeout=90)
                    assert done, f"the node cannot reach the player at {address}"
                elif len(system_kills()) > seen:
                    raise RuntimeError(f"Android killed the app before playback ({system_kills()[-1]})")
                play_here()
                break
            except (AssertionError, RuntimeError) as e:
                kills = system_kills()
                if len(kills) == seen:
                    raise
                if attempt == 3:
                    raise SystemExit(f"FAIL: Android kept killing the app: {kills[-1]}") from None
                log(f"Android killed the app while it played, not a crash ({kills[-1]}); starting it again ({e})")
        log("the phone is a zone, plays in real time, and keeps playing in the background")
        if page_picker:
            in_app_player(address, track)
            log("the in-app player is the app's own: real time, in the background, and it gives the output to the node's zone")
            if os.environ.get("PM_UI_TOUR"):
                page_to_phone_zone(address, track)
        else:
            log(f"in-app player not checked here: {PAGE_PICKER_NOTE}")

        # Started again with the node saved: it reconnects and the service starts again
        adb("shell", "am", "force-stop", PKG)
        fresh_logcat()
        adb("logcat", "-c")
        adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
        seen, mark = wait_page("the node's page after a restart", relaunch=True, seen=0)
        until_alive("the player service after a restart", lambda: "player service started" in logcat()[mark:], seen, timeout=90)
        shot("4-restarted")
        log("restarted: reconnected to the saved node, player service started")
        run_ui_tour()

        # A crash: the next launch shows the report, and Continue carries on
        crashed = subprocess.run(["adb", "shell", "am", "crash", PKG], capture_output=True, text=True, timeout=60)
        if crashed.returncode != 0 or "Unknown command" in crashed.stdout + crashed.stderr:
            log(f"crash report check skipped: `am crash` is not available here ({crashed.stderr.strip()})")
        else:
            time.sleep(3)
            # Android may kill the app again right after (Play services restarting on the emulator:
            # "depends on provider …FontsProvider in dying proc", release run for fd2d80e0, API 33).
            # The report stays until Continue, so the app is started again and shows it once more.
            # Kills are counted before the start, so one logged while `am start -W` waits counts too.
            seen = len(system_kills())
            adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
            for attempt in (1, 2, 3):
                def report_or_killed():
                    if len(system_kills()) > seen:
                        return "killed"
                    return "report" if any("closed unexpectedly" in n for n in ui_nodes()) else None
                got = until("the crash report", report_or_killed, timeout=60, every=2)
                if got == "report":
                    break
                kills = system_kills()
                seen = len(kills)
                if attempt == 3:
                    raise SystemExit(f"FAIL: Android kept killing the app: {kills[-1]}")
                log(f"Android killed the app, not a crash ({kills[-1]}); starting it again")
                adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
            shot("5-crash-report")
            # A release build cannot be read with run-as: read the report off the screen
            report = "\n".join(re.findall(r'text="([^"]*)"', "\n".join(ui_nodes())))
            (out / "crash-report.txt").write_text(report)
            # The newest entry's title shows in words above the details
            assert "Java exception" in report or "crashed" in report or "Rust panic" in report, f"the report says: {report[:600]!r}"
            log("the crash report shows on the next launch")
            tap(lambda n: 'text="Continue"' in n, "Continue")
            wait_page("the node's page after the report", relaunch=True)
            log("Continue reconnects to the node")
        if page_picker:
            offline_playback(node, track)
            log("PASS: the phone is a zone, plays in real time and in the background, the in-app player is the app's own, survives a restart, reports a crash, and plays a downloaded song with no network")
        else:
            log(f"offline playback not checked here: {PAGE_PICKER_NOTE}")
            log("PASS: the phone is a zone, plays in real time and in the background, survives a restart and reports a crash")
    finally:
        lc.terminate()


# --self-test: the lock-screen decision on SYNTHETIC samples, written here by hand in the formats
# Android prints (not captured from a device or CI run). No adb, no emulator, no arguments.
def _policy(showing, occluded="false", dreaming="false", monitor=None, indent="    "):
    """A made-up `dumpsys window policy` tail with a KeyguardServiceDelegate block."""
    i2 = indent + "  "
    text = (f"WINDOW MANAGER POLICY STATE (dumpsys window policy)\n{indent}mSafeMode=false mSystemReady=true\n"
            f"{indent}KeyguardServiceDelegate\n{i2}showing={showing}\n{i2}inputRestricted={showing}\n"
            f"{i2}occluded={occluded}\n{i2}secure=false\n{i2}dreaming={dreaming}\n{i2}systemIsReady=true\n"
            f"{i2}deviceHasKeyguard=true\n{i2}enabled=true\n{i2}screenState=SCREEN_STATE_ON\n"
            f"{i2}interactiveState=INTERACTIVE_STATE_AWAKE\n")
    if monitor is not None:
        text += f"{i2}KeyguardStateMonitor\n{i2}  mIsShowing={monitor}\n{i2}  mSimSecure=false\n{i2}  mTrusted=false\n"
    return text + f"{indent}mHomePressed=false\n"


def _ui(*nodes):
    """A made-up uiautomator dump: (package, resource-id, text, content-desc) per node."""
    body = "".join(f'<node index="{k}" text="{t}" resource-id="{r}" class="android.widget.TextView" package="{p}" '
                   f'content-desc="{d}" bounds="[0,{k * 100}][1080,{k * 100 + 90}]" />' for k, (p, r, t, d) in enumerate(nodes))
    return f"<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation=\"0\">{body}</hierarchy>"


SAMPLE_AWAKE = "POWER MANAGER (dumpsys power)\n  mWakefulness=Awake\n  mWakefulnessChanging=false\n"
SAMPLE_ASLEEP = "POWER MANAGER (dumpsys power)\n  mWakefulness=Asleep\n  mWakefulnessChanging=false\n"
SAMPLE_APP_HOME = _ui((PKG, "", "Home", ""), (PKG, "", "Nothing playing", ""), (PKG, "", "", "Library"))
SAMPLE_SHADE = _ui((SYSTEMUI, f"{SYSTEMUI}:id/clock", "12:00", ""), (SYSTEMUI, f"{SYSTEMUI}:id/header_title", "Tone", ""),
                   (SYSTEMUI, f"{SYSTEMUI}:id/header_artist", "This phone", ""), (SYSTEMUI, "", "", "Pause"),
                   (SYSTEMUI, f"{SYSTEMUI}:id/clear_all", "Clear all", ""))
SAMPLE_KEYGUARD_BARE = _ui((SYSTEMUI, f"{SYSTEMUI}:id/keyguard_status_view", "", ""), (SYSTEMUI, f"{SYSTEMUI}:id/lockscreen_clock_view", "12:00", ""),
                           (SYSTEMUI, f"{SYSTEMUI}:id/keyguard_indication_text", "Swipe up to open", ""))
SAMPLE_KEYGUARD_MEDIA = _ui((SYSTEMUI, f"{SYSTEMUI}:id/keyguard_status_view", "", ""), (SYSTEMUI, f"{SYSTEMUI}:id/lockscreen_clock_view", "12:00", ""),
                            (SYSTEMUI, f"{SYSTEMUI}:id/header_title", "Tone", ""), (SYSTEMUI, f"{SYSTEMUI}:id/header_artist", "This phone", ""),
                            (SYSTEMUI, "", "", "Pause"), (SYSTEMUI, f"{SYSTEMUI}:id/keyguard_indication_text", "Swipe up to open", ""))


def self_test():
    failed = []

    def check(cond, what):
        print(("ok   " if cond else "FAIL ") + what)
        if not cond:
            failed.append(what)

    def verdict(policy, power, xml, title="Tone"):
        return lock_screen_verdict(policy, power, xml, title)[0]

    unlocked = _policy("false", monitor="false")
    locked = _policy("true", monitor="true")
    # The four the lock screen's screenshot turns on
    check(not verdict(unlocked, SAMPLE_AWAKE, SAMPLE_APP_HOME), "REJECT: the app's Home page, unlocked (#329's first 7-lock-screen.png)")
    check(not verdict(unlocked, SAMPLE_AWAKE, SAMPLE_SHADE), "REJECT: the notification shade with the track, no keyguard")
    check(not verdict(locked, SAMPLE_AWAKE, SAMPLE_KEYGUARD_BARE), "REJECT: the keyguard without the track")
    check(verdict(locked, SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA), "ACCEPT: the keyguard with the track on it")
    # Fail closed
    check(not verdict(_policy("true", occluded="true", monitor="true"), SAMPLE_AWAKE, SAMPLE_APP_HOME),
          "REJECT: the keyguard covered by the app (occluded=true)")
    check(not verdict(_policy("true", occluded="true", monitor="true"), SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA),
          "REJECT: occluded=true, whatever the dump shows")
    check(not verdict(_policy("true", dreaming="true", monitor="true"), SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA), "REJECT: dreaming over the keyguard")
    check(not verdict(locked, SAMPLE_ASLEEP, SAMPLE_KEYGUARD_MEDIA), "REJECT: the screen asleep")
    check(not verdict(locked, "POWER MANAGER\n  mScreenOn=?\n", SAMPLE_KEYGUARD_MEDIA), "REJECT: dumpsys power without mWakefulness")
    check(not verdict("WINDOW MANAGER POLICY STATE\n    mSafeMode=false\n", SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA),
          "REJECT: no known keyguard flag (an unknown format)")
    check(not verdict(_policy("true", monitor="false"), SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA), "REJECT: keyguard flags that disagree")
    check(not verdict(locked, SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA, title=""), "REJECT: no track title to look for")
    check(not verdict(locked, SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA, title="Another track"), "REJECT: another title on the lock screen")
    check(not verdict(locked, SAMPLE_AWAKE, ""), "REJECT: an empty screen dump")
    check(not verdict(locked, SAMPLE_AWAKE, _ui((PKG, "", "Tone", ""))), "REJECT: the title only in the app's own nodes")
    check(not verdict("    showing=true\n    occluded=false\n", SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA),
          "REJECT: a bare showing=true outside the KeyguardServiceDelegate block")
    # The other spellings
    check(verdict(_policy("true"), SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA), "ACCEPT: KeyguardServiceDelegate showing=true alone")
    check(verdict("  mShowingLockscreen=true mShowingDream=false mDreamingLockscreen=false\n", SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA),
          "ACCEPT: the older mShowingLockscreen=true")
    check(not verdict("  mShowingLockscreen=true mShowingDream=true mDreamingLockscreen=true\n", SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA),
          "REJECT: the older mDreamingLockscreen=true")
    check(verdict("  isKeyguardShowing=true\n", SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA), "ACCEPT: isKeyguardShowing=true")
    check(not verdict("  mKeyguardShowing=false\n", SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA), "REJECT: mKeyguardShowing=false")
    check(verdict(locked, SAMPLE_AWAKE, SAMPLE_KEYGUARD_MEDIA, title="tone"), "ACCEPT: the title in another case")
    check(verdict(locked, SAMPLE_AWAKE, _ui((SYSTEMUI, "", "R&amp;B", ""), (SYSTEMUI, "", "Swipe up to open", "")), title="R&B"),
          "ACCEPT: an XML-escaped title")
    # What unlock() waits for
    check(keyguard_state(unlocked)[0] == "hidden", "unlock: no keyguard is seen as hidden")
    check(keyguard_state(locked)[0] == "showing", "unlock: the keyguard is seen as showing")
    check(keyguard_state("")[0] == "unknown", "unlock: nothing known is not hidden")
    # uiautomator unable to dump the lock screen (the playing track's progress never lets it idle):
    # read from the focused window and the app's media session, only then
    idle = "ERROR: could not get idle state."
    shade = f"mCurrentFocus=Window{{4f1c2a7 u0 NotificationShade}}\nmFocusedApp=ActivityRecord{{91d3 u0 {PKG}/.MainActivity t9}}"
    app_focus = f"mCurrentFocus=Window{{8e2b11 u0 {PKG}/{PKG}.MainActivity}}\nmFocusedApp=ActivityRecord{{91d3 u0 {PKG}/.MainActivity t9}}"
    playing = (f"    {PKG} {PKG}/MediaControl (userId=0)\n      package={PKG}\n      active=true\n"
               "      state=PlaybackState {state=PLAYING(3), position=10962, speed=1.0, actions=823}\n"
               "      metadata: size=5, description=Tone, This phone, null\n")
    paused = playing.replace("state=PLAYING(3)", "state=PAUSED(2)")

    def fallback(policy=locked, power=SAMPLE_AWAKE, xml="", said=idle, focus=shade, session=playing, title="Tone"):
        return lock_screen_verdict(policy, power, xml, title, dump_said=said, focus=focus, session=session)[0]

    check(fallback(), "ACCEPT: no dump (could not get idle state), System UI's lock-screen window focused, the session playing the track")
    check(fallback(said="ERROR: null root node returned by UiTestAutomationBridge."), "ACCEPT: no dump (null root node), the same")
    check(not fallback(said=""), "REJECT: an empty dump uiautomator gave no reason for")
    check(not fallback(said="UI hierchary dumped to: /sdcard/lock.xml"), "REJECT: an empty dump uiautomator says it wrote")
    check(not fallback(focus=app_focus), "REJECT: no dump, the app holding the focus")
    check(not fallback(focus="mCurrentFocus=null\nmFocusedApp=null"), "REJECT: no dump, nothing focused")
    check(not fallback(focus=""), "REJECT: no dump, no mCurrentFocus at all")
    check(not fallback(session=paused), "REJECT: no dump, the session paused")
    check(not fallback(session=playing.replace("active=true", "active=false")), "REJECT: no dump, the session inactive")
    check(not fallback(session=""), "REJECT: no dump, no session of the app")
    check(not fallback(title="Another track"), "REJECT: no dump, the session playing another track")
    check(not fallback(title=""), "REJECT: no dump, no track title to look for")
    check(not fallback(policy=unlocked), "REJECT: no dump, the shade over an unlocked screen (no keyguard)")
    check(not fallback(policy=_policy("true", occluded="true", monitor="true")), "REJECT: no dump, the keyguard covered")
    check(not fallback(power=SAMPLE_ASLEEP), "REJECT: no dump, the screen asleep")
    check(not fallback(xml=SAMPLE_APP_HOME), "REJECT: a dump of the app's Home, whatever uiautomator also said")
    check(not fallback(xml=SAMPLE_KEYGUARD_BARE), "REJECT: a dump of the keyguard without the track, whatever the session says")
    check(not fallback(focus=shade + "\n" + app_focus), "REJECT: no dump, the app focused on another display line")
    check(not fallback(focus="mCurrentFocus=Window{77aa u0 StatusBar}"), "REJECT: no dump, the status bar focused (not the lock screen)")
    # The app's own block of `dumpsys media_session`, never another app's session after it
    other = ("    com.other.player com.other.player/Session (userId=0)\n      package=com.other.player\n      active=true\n"
             "      state=PlaybackState {state=PLAYING(3), position=1, speed=1.0}\n      metadata: size=3, description=Tone, x, y\n")
    dump = "  Sessions Stack - have 2 sessions:\n" + paused + other
    ours = session_block(dump)
    check(ours.lstrip().startswith(f"package={PKG}") and "com.other.player" not in ours and "PAUSED(2)" in ours,
          "session block: the app's own lines only, up to the next session")
    check(not media_session_playing(ours, "Tone")[0], "REJECT: the app paused while another app plays the same title")
    check(session_block(other) == "", "session block: none for an app without a session")
    # A song row's buttons, found by the name the row gives them (the WebView's dump of a row)
    row = ['<node index="0" text="" resource-id="" class="android.widget.Button" content-desc="More for Tone" bounds="[900,600][1000,700]" />',
           '<node index="1" text="" resource-id="" class="android.widget.Button" content-desc="Play Tone" bounds="[0,600][100,700]" />',
           '<node index="2" text="" resource-id="" class="android.widget.Button" content-desc="More for Tone &amp; Echo" bounds="[900,700][1000,800]" />',
           '<node index="3" text="More" resource-id="" class="android.view.View" content-desc="" bounds="[0,0][1,1]" />']
    check(next((n for n in row if named("More for Tone")(n)), None) is row[0], "a song's ⋯ found by its name, More for Tone")
    check(next((n for n in row if named("Play Tone")(n)), None) is row[1], "a song's play button found by its name, Play Tone")
    check(next((n for n in row if named("More for Tone & Echo")(n)), None) is row[2], "a name with & read back from the dump's escaping")
    check(not any(named("More for Ton")(n) for n in row), "REJECT: part of a name is not the name")
    check(named("Play Tone")('<node text="" content-desc="Play Tone, Play from here" />'), "a name with the tooltip after it")
    check(not named("More")('<node subtext="More" content-desc="" />'), "REJECT: another attribute ending in text")
    check(next((n for n in row if named("More")(n)), None) is row[3], "a bare More is only the node named More")
    # The launcher's "isn't responding" dialog is closed, another app's waited out; the app's own is a failure
    def dialog(title):
        return re.findall(r"<node [^>]*>", _ui(
            ("android", "android:id/alertTitle", title, ""), ("android", "android:id/aerr_close", "Close app", ""),
            ("android", "android:id/aerr_wait", "Wait", "")))

    launcher = not_responding(dialog("Pixel Launcher isn't responding"))
    check(launcher is not None and launcher[0] == "system" and launcher[1] == "Pixel Launcher isn't responding"
          and 'aerr_close' in (launcher[2] or ""), "the launcher not responding: its Close app button is found")
    check('aerr_wait' in (not_responding(dialog("Pixel Launcher isn't responding")[:1] + dialog("x")[2:])[2] or ""),
          "the launcher's dialog without a Close app button: its Wait button")
    other = not_responding(dialog("System UI isn't responding"))
    check(other is not None and other[0] == "system" and 'aerr_wait' in (other[2] or ""), "another system app not responding: its Wait button, never Close app")
    check(not_responding(dialog("Pixel Launcher isn&apos;t responding"))[0] == "system", "the same with the apostrophe escaped")
    own = not_responding(dialog("Odeion isn't responding"))
    check(own is not None and own[0] == "app" and own[2] is None, "REJECT: the app's own dialog is a failure, never waited out")
    check(not_responding(re.findall(r"<node [^>]*>", SAMPLE_APP_HOME)) is None, "no dialog on the app's own page")
    # A volume key is pressed only with the app's own window in front
    window = "  mCurrentFocus=Window{{8e2b11 u0 {}}}\n  mFocusedApp=ActivityRecord{{91d3 u0 " + PKG + "/.MainActivity t9}}\n"
    app_window = window.format(f"{PKG}/{PKG}.MainActivity")
    check(app_in_front(app_window)[0], "the app's window has the focus")
    check(app_in_front("  mCurrentFocus=null\n" + app_window)[0], "the same beside a display with nothing focused")
    check(not app_in_front(window.format("Application Not Responding: com.google.android.apps.nexuslauncher"))[0],
          "REJECT: the launcher's dialog over the app (the app still mFocusedApp)")
    check(not app_in_front(window.format(f"Application Not Responding: {PKG}"))[0], "REJECT: the app's own dialog is not the app's window")
    check(not app_in_front(window.format("NotificationShade") + app_window)[0], "REJECT: another window focused on another display line")
    check(not app_in_front("  mCurrentFocus=null\n")[0] and not app_in_front("")[0], "REJECT: nothing focused, or no mCurrentFocus")
    # The app's own update question is answered with Later; the same words on a page are no dialog
    offer = re.findall(r"<node [^>]*>", _ui(
        (PKG, "android:id/alertTitle", "Update Odeion", ""), (PKG, "android:id/message", "Odeion 0.2.4-637 is available", ""),
        (PKG, "android:id/button2", "LATER", ""), (PKG, "android:id/button1", "INSTALL", "")))
    check(update_offer(offer) is offer[2], "the update question: its Later button is found (LATER, any case)")
    bare = [n.replace('resource-id="android:id/button2"', 'resource-id=""') for n in offer]
    check(update_offer(bare) is bare[2], "the same by its words when the button has no id")
    check(update_offer(re.findall(r"<node [^>]*>", _ui((PKG, "", "Update Odeion", ""), (PKG, "", "Later", "")))) is None,
          "REJECT: the words on a page (no dialog title) are not the question")
    check(update_offer(re.findall(r"<node [^>]*>", SAMPLE_APP_HOME)) is None, "no update question on the app's own page")
    check(not_responding(['<node text="" content-desc="Song isn\'t responding" bounds="[0,0][1,1]" />']) is None,
          "REJECT: the words in a name (content-desc) are not the dialog")
    # ...and it ends a wait at once instead of being retried until the deadline
    def stuck():
        raise AppNotResponding("the app itself is not responding")

    began = time.time()
    try:
        until("a control", stuck, timeout=30)
        ended = "returned"
    except AppNotResponding:
        ended = "raised"
    check(ended == "raised" and time.time() - began < 5, "the app's own dialog ends a wait at once")
    _self_test_notification_prompt(check)
    _self_test_system_kills(check)
    if failed:
        print(f"self-test FAILED: {len(failed)} check(s)")
        return 1
    print("self-test ok: the lock screen's screenshot is taken only on an awake, uncovered keyguard with the track on it")
    return 0


def _self_test_notification_prompt(check):
    """ui_nodes() with stubbed adb: "Don't allow" is tapped only while the dialog is on the screen."""
    from unittest.mock import patch

    mod = sys.modules[__name__]
    dialog = _ui(("com.google.android.permissioncontroller", "", "Don\u2019t allow", ""))
    asking = "  mCurrentFocus=Window{b2bed1b u0 com.google.android.permissioncontroller/com.android.permissioncontroller.permission.ui.GrantPermissionsActivity}\n"
    page = f"  mCurrentFocus=Window{{a844148 u0 {PKG}/{PKG}.MainActivity}}\n"

    def refuse(screens):
        """The taps made and the nodes returned, for (dump, focus) one after another; the last one stays."""
        taps, at = [], [-1]

        def fake_adb(*args, **_):
            if args[:3] == ("shell", "uiautomator", "dump"):
                at[0] = min(at[0] + 1, len(screens) - 1)
            elif args[:2] == ("exec-out", "cat"):
                return screens[at[0]][0]
            elif args[:3] == ("shell", "dumpsys", "window"):
                return screens[at[0]][1]
            elif args[:3] == ("shell", "input", "tap"):
                taps.append(args[3:])
            return ""

        with patch.object(mod, "adb", side_effect=fake_adb), patch.object(mod, "log"), patch.object(mod.time, "sleep"):
            nodes = "\n".join(ui_nodes())
        return len(taps), nodes

    taps, nodes = refuse([(dialog, asking), (dialog, page), (SAMPLE_APP_HOME, page)])
    check(taps == 1 and not PROMPT.search(nodes), f"the notification prompt still in a dump after it closed: not tapped again (taps={taps})")
    taps, nodes = refuse([(dialog, asking), (dialog, asking), (SAMPLE_APP_HOME, page)])
    check(taps == 2 and not PROMPT.search(nodes), f"the notification prompt still open after a tap: tapped again (taps={taps})")
    check(permission_window(asking.replace("com.google.android.permissioncontroller/", "com.android.permissioncontroller/")),
          "the permission dialog of an image without Google's apps")
    check(not permission_window("  mCurrentFocus=null\n"), "REJECT: nothing focused is not the permission dialog")


def _self_test_system_kills(check):
    """Both waits that used to miss Play services killing Odeion (API 34 first connect, API 33 first
    playback): run() with stubbed adb/node and a simulated clock."""
    from contextlib import ExitStack
    import tempfile
    from unittest.mock import patch

    mod = sys.modules[__name__]
    kill_reason = "depends on provider com.google.android.gms/.fonts.provider.FontsProvider in dying proc com.google.android.gms.persistent"

    def run_case(sdk, mode):
        """mode: 'connect_kill_1', 'connect_kill_2', 'connect_kill_3', 'connect_crash', 'connect_timeout',
        'play_kill_before_1', 'play_kill_during_1', 'play_kill_2', 'play_kill_3', 'play_crash', 'play_timeout'."""
        now = [0.0]
        launches = []
        stage = ["form"]
        alive = [False]
        pid = [4000]
        form_kills_left = [{"form_kill_1": 1, "form_kill_2": 2, "form_kill_3": 3}.get(mode, 0)]
        connect_kills_left = [{"connect_kill_1": 1, "connect_kill_2": 2, "connect_kill_3": 3}.get(mode, 0)]
        play_kills_left = [{"play_kill_before_1": 1, "play_kill_during_1": 1, "play_kill_2": 2, "play_kill_3": 3}.get(mode, 0)]
        play_queued_at = [None]
        play_polls = [0]
        pending_reg = [None]
        reregistered_after_delay = [False]
        logs = []
        phase_times = {}

        with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
            out_dir = Path(tmp)
            log_file = out_dir / "logcat.txt"
            log_file.write_text("")

            def append_log(line):
                log_file.write_text(log_file.read_text() + line + "\n")

            def kill_app():
                alive[0] = False
                pending_reg[0] = None
                append_log(f"01-01 00:00:{int(now[0]):02d}.000 I/ActivityManager(  100): Killing {pid[0]}:{PKG}/u0a191 (adj 0): {kill_reason}")

            def crash_app():
                alive[0] = False
                pending_reg[0] = None
                append_log(f"01-01 00:00:{int(now[0]):02d}.000 E/AndroidRuntime(  100): FATAL EXCEPTION: main\n"
                           f"Process: {PKG}, PID: {pid[0]}\n"
                           f"01-01 00:00:{int(now[0]):02d}.010 I/ActivityManager(  100): Process {PKG} (pid {pid[0]}) has died: fg TOP")

            def fake_sleep(secs):
                now[0] += secs
                if pending_reg[0] is not None and now[0] >= pending_reg[0]:
                    pending_reg[0] = None
                    reregistered_after_delay[0] = True
                    append_log(f"01-01 00:00:{int(now[0]):02d}.000 I/pubky-music({pid[0]}): player service started")
                    append_log(f"01-01 00:00:{int(now[0]):02d}.000 I/pubky-music({pid[0]}): player registered with the node address=10.0.2.16:7790 outputs=1")

            def fake_adb(*args, **_):
                if args[:3] == ("shell", "getprop", "ro.build.version.sdk"):
                    return f"{sdk}\n"
                if args[:2] == ("shell", "logcat") or args == ("logcat", "-c"):
                    return ""
                if args[:4] == ("shell", "am", "start", "-W"):
                    pid[0] += 1
                    alive[0] = True
                    launches.append((stage[0], now[0]))
                    if stage[0] == "connecting" and mode == "connect_kill_1" and connect_kills_left[0] == 0:
                        # Relaunch must wait for the new process's registration rather than reusing launch 1's
                        pending_reg[0] = now[0] + 4.0
                    elif stage[0] in ("connecting", "playback", "restarted"):
                        append_log(f"01-01 00:00:{int(now[0]):02d}.000 I/pubky-music({pid[0]}): player service started")
                        append_log(f"01-01 00:00:{int(now[0]):02d}.000 I/pubky-music({pid[0]}): player registered with the node address=10.0.2.16:7790 outputs=1")
                    if stage[0] == "connecting":
                        if connect_kills_left[0] > 0:
                            connect_kills_left[0] -= 1
                            kill_app()
                        elif mode == "connect_crash":
                            crash_app()
                    return ""
                if args[:3] == ("shell", "input", "keyevent") and args[3] == "66":
                    stage[0] = "connecting"
                    phase_times["connect_start"] = now[0]
                    # First launch registered before Play services killed it, before Now playing showed
                    append_log(f"01-01 00:00:{int(now[0]):02d}.000 I/pubky-music({pid[0]}): player service started")
                    append_log(f"01-01 00:00:{int(now[0]):02d}.000 I/pubky-music({pid[0]}): player registered with the node address=10.0.2.16:7790 outputs=1")
                    if connect_kills_left[0] > 0:
                        connect_kills_left[0] -= 1
                        kill_app()
                    elif mode == "connect_crash":
                        crash_app()
                    return ""
                if args[:3] == ("shell", "am", "force-stop"):
                    alive[0] = False
                    stage[0] = "restarted"
                    return ""
                if args[:4] == ("shell", "dumpsys", "activity", "services"):
                    return "PlayerService isForeground=true"
                return ""

            def fake_ui_nodes(evidence=False):
                if stage[0] == "connecting" and (not alive[0] or mode == "connect_timeout"):
                    return ['<node text="Home" package="com.google.android.apps.nexuslauncher" bounds="[0,0][100,100]" />']
                return ['<node text="Now playing" package="' + PKG + '" bounds="[0,0][100,100]" />']

            def fake_shot(name):
                if name == "2-connected":
                    stage[0] = "playback"
                    phase_times["playback_start"] = now[0]
                    if mode == "play_kill_before_1" and play_kills_left[0] > 0:
                        play_kills_left[0] -= 1
                        now[0] += 5.0
                        kill_app()

            def fake_api(method, path, body=None, timeout=30):
                if path == "/v1/info":
                    return {"version": "0.1.0"}
                if path == "/v1/library/tracks":
                    return [{"id": "t1", "title": "Tone"}]
                if path == "/v1/node/settings":
                    return {}
                if path == "/v1/outputs":
                    return [{"id": "net:10.0.2.16:7790/audio", "name": "Speaker or headphones"}]
                if path == "/v1/zones":
                    return [{"id": "z1", "name": "Phone", "output": "net:10.0.2.16:7790/audio"}]
                if path == "/v1/zones/z1/queue":
                    play_queued_at[0] = now[0]
                    phase_times.setdefault("first_queue", now[0])
                    play_polls[0] = 0
                    return {}
                if path == "/v1/zones/z1":
                    play_polls[0] += 1
                    if mode in ("play_kill_during_1", "play_kill_2", "play_kill_3") and play_kills_left[0] > 0 and alive[0]:
                        play_kills_left[0] -= 1
                        kill_app()
                    elif mode == "play_crash" and alive[0]:
                        crash_app()
                    pos = None
                    if alive[0] and mode != "play_timeout" and play_queued_at[0] is not None:
                        pos = 1000 + int((now[0] - play_queued_at[0]) * 1000)
                    return {
                        "id": "z1",
                        "name": "Phone",
                        "transport": "playing",
                        "now_playing": {"source_format": "wav", "output_format": "wav", "position_ms": pos},
                    }
                return {}

            def fake_tap(pred, what):
                pass

            def fake_type_into(pred, what, text, readable=True):
                if stage[0] == "form" and what == "the token field":
                    if form_kills_left[0] > 0:
                        form_kills_left[0] -= 1
                        kill_app()
                        raise RuntimeError("timed out waiting for the token field")
                    if mode == "form_crash":
                        crash_app()
                        raise RuntimeError("timed out waiting for the token field")
                    if mode == "form_timeout":
                        raise RuntimeError("timed out waiting for the token field")

            class DummyProc:
                def terminate(self):
                    pass

            # Enter patches via ExitStack so Python 3.12 stays well below CO_MAXBLOCKS (20).
            for ctx in (
                patch.object(mod, "out", out_dir, create=True),
                patch.object(mod, "apk", "fixture.apk", create=True),
                patch.object(mod, "node_bin", "fixture-node", create=True),
                patch.object(mod, "adb", side_effect=fake_adb),
                patch.object(mod, "api", side_effect=fake_api),
                patch.object(mod, "ui_nodes", side_effect=fake_ui_nodes),
                patch.object(mod, "prepare_node_transport", return_value="10.0.2.16:17788"),
                patch.object(mod, "relay"),
                patch.object(mod, "tap", side_effect=fake_tap),
                patch.object(mod, "type_into", side_effect=fake_type_into),
                patch.object(mod, "shot", side_effect=fake_shot),
                patch.object(mod, "check_status_bar"),
                patch.object(mod, "media_controls"),
                patch.object(mod, "log", side_effect=lambda m: logs.append(str(m))),
                patch.object(mod.subprocess, "Popen", return_value=DummyProc()),
                patch.object(mod.subprocess, "run", return_value=type("R", (), {"returncode": 1, "stdout": "Unknown command", "stderr": "Unknown command"})()),
                patch.object(mod.time, "time", side_effect=lambda: now[0]),
                patch.object(mod.time, "sleep", side_effect=fake_sleep),
            ):
                stack.enter_context(ctx)
            try:
                run(DummyProc())
                return None, launches, logs, phase_times, play_queued_at[0], reregistered_after_delay[0]
            except BaseException as exc:  # noqa: BLE001 (SystemExit / RuntimeError under test)
                return exc, launches, logs, phase_times, play_queued_at[0], reregistered_after_delay[0]

    # Case 0 (API 34): Play services kills the app while filling the connect form (release 52688790084)
    exc, launches, logs, _, _, _ = run_case(34, "form_kill_1")
    form_starts = sum(1 for st, _ in launches if st == "form")
    check(exc is None and form_starts == 2 and any(kill_reason in m for m in logs),
          f"API 34 connect form: 1 Play services kill restarts and refills form once (exc={exc!r}, starts={form_starts})")

    exc, launches, _, _, _, _ = run_case(34, "form_kill_2")
    form_starts = sum(1 for st, _ in launches if st == "form")
    check(exc is None and form_starts == 3,
          f"API 34 connect form: 2 Play services kills restart twice and pass (exc={exc!r}, starts={form_starts})")

    exc, launches, _, _, _, _ = run_case(34, "form_kill_3")
    form_starts = sum(1 for st, _ in launches if st == "form")
    check(isinstance(exc, SystemExit) and kill_reason in str(exc) and form_starts == 3,
          f"API 34 connect form: 3 kills fail after at most 2 restarts naming kill (exc={exc!r}, starts={form_starts})")

    exc, launches, _, _, _, _ = run_case(34, "form_crash")
    form_starts = sum(1 for st, _ in launches if st == "form")
    check(isinstance(exc, RuntimeError) and form_starts == 1,
          f"API 34 connect form: a real crash still fails without restart (exc={exc!r}, starts={form_starts})")

    exc, launches, _, _, _, _ = run_case(34, "form_timeout")
    form_starts = sum(1 for st, _ in launches if st == "form")
    check(isinstance(exc, RuntimeError) and form_starts == 1,
          f"API 34 connect form: a form timeout without kill fails without restart (exc={exc!r}, starts={form_starts})")

    # Case 1 (API 34): killed right after player registered, before "the node's page in the app"
    exc, launches, logs, pt, _, waited_rereg = run_case(34, "connect_kill_1")
    connect_restarts = sum(1 for st, _ in launches if st == "connecting")
    check(exc is None and connect_restarts == 1 and waited_rereg and any(kill_reason in m for m in logs),
          f"API 34 first connect: 1 Play services kill restarts once, waits for new registration, and names kill (exc={exc!r}, restarts={connect_restarts})")

    exc, launches, logs, _, _, _ = run_case(34, "connect_kill_2")
    connect_restarts = sum(1 for st, _ in launches if st == "connecting")
    check(exc is None and connect_restarts == 2,
          f"API 34 first connect: 2 Play services kills restart twice and pass (exc={exc!r}, restarts={connect_restarts})")

    exc, launches, logs, _, _, _ = run_case(34, "connect_kill_3")
    connect_restarts = sum(1 for st, _ in launches if st == "connecting")
    check(isinstance(exc, SystemExit) and kill_reason in str(exc) and connect_restarts == 2,
          f"API 34 first connect: 3 kills fail after at most 2 restarts naming kill (exc={exc!r}, restarts={connect_restarts})")

    exc, launches, _, _, _, _ = run_case(34, "connect_crash")
    connect_restarts = sum(1 for st, _ in launches if st == "connecting")
    check(isinstance(exc, RuntimeError) and connect_restarts == 0,
          f"API 34 first connect: a real crash still fails without restart (exc={exc!r}, restarts={connect_restarts})")

    exc, launches, _, _, _, _ = run_case(34, "connect_timeout")
    connect_restarts = sum(1 for st, _ in launches if st == "connecting")
    check(isinstance(exc, RuntimeError) and connect_restarts == 0,
          f"API 34 first connect: a page that never comes still fails without restart (exc={exc!r}, restarts={connect_restarts})")

    # Case 2 (API 33): killed 5 s before the first play, or while waiting for first playback
    exc, launches, logs, pt, second_q, _ = run_case(33, "play_kill_before_1")
    play_restarts = sum(1 for st, _ in launches if st == "playback")
    before_delta = (second_q - pt["playback_start"]) if (second_q is not None and "playback_start" in pt) else 999
    check(exc is None and play_restarts == 1 and before_delta < 15 and any(kill_reason in m for m in logs),
          f"API 33 first play: kill 5 s before play restarts once without 30 s wait and names kill (exc={exc!r}, restarts={play_restarts}, delta={before_delta:.1f}s)")

    exc, launches, logs, pt, second_q, _ = run_case(33, "play_kill_during_1")
    play_restarts = sum(1 for st, _ in launches if st == "playback")
    wait_delta = (second_q - pt["first_queue"]) if (second_q is not None and "first_queue" in pt) else 999
    check(exc is None and play_restarts == 1 and any(kill_reason in m for m in logs) and wait_delta < 10,
          f"API 33 first play: kill during playback wait breaks early without 30 s hang (exc={exc!r}, restarts={play_restarts}, delta={wait_delta:.1f}s)")

    exc, launches, logs, _, _, _ = run_case(33, "play_kill_2")
    play_restarts = sum(1 for st, _ in launches if st == "playback")
    check(exc is None and play_restarts == 2,
          f"API 33 first play: 2 kills restart twice and pass (exc={exc!r}, restarts={play_restarts})")

    exc, launches, logs, _, _, _ = run_case(33, "play_kill_3")
    play_restarts = sum(1 for st, _ in launches if st == "playback")
    check(isinstance(exc, SystemExit) and kill_reason in str(exc) and play_restarts == 2,
          f"API 33 first play: 3 kills fail after at most 2 restarts naming kill (exc={exc!r}, restarts={play_restarts})")

    exc, launches, _, _, _, _ = run_case(33, "play_crash")
    play_restarts = sum(1 for st, _ in launches if st == "playback")
    check(isinstance(exc, RuntimeError) and play_restarts == 0,
          f"API 33 first play: a real crash still fails without restart (exc={exc!r}, restarts={play_restarts})")

    exc, launches, _, _, _, _ = run_case(33, "play_timeout")
    play_restarts = sum(1 for st, _ in launches if st == "playback")
    check(isinstance(exc, RuntimeError) and play_restarts == 0,
          f"API 33 first play: playback that never comes still fails without restart (exc={exc!r}, restarts={play_restarts})")


if __name__ == "__main__":
    if SELF_TEST:
        sys.exit(self_test())
    try:
        main()
    except Exception as e:
        log(f"FAIL: {e!r}")
        try:
            shot("fail")
        except Exception:  # noqa: BLE001
            pass
        sys.exit(1)
