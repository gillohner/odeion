#!/usr/bin/env python3
"""The Android app updating itself, on an emulator (CI: android.yml, update).

Two x86_64 builds signed with one throwaway key, both with the `update-feed-fixture` and
`phone-mode-fixture` features (crates/pm-desktop/src/update.rs, phone.rs): build N (versionCode
1000) and build N+1 (1001). Their feed is http://127.0.0.1:18480/latest.json, served here on the runner (written by
tools/release/updater-manifest.py, as a release does) and made the phone's localhost with
`adb reverse`. Nothing reaches GitHub or any account.

1. Tampered: N is installed and starts; the feed offers N+1 but the APK served is not the file
   the feed names. The app asks, Install is tapped; the app must refuse the download and Android
   must keep N.
   A hostile page: this build's page asks for the install every 2 s without a press
   (update.rs, HOSTILE_PAGE_JS); nothing more may be downloaded.
   Settings: the app opens in phone mode (`phone-mode-fixture`), so its own Settings > This device is
   there. Try again is pressed: "Install unknown apps" is off, so the app asks for that before it
   downloads anything; Not now ends it. Allowed, the next press downloads, and is refused as above.
2. Update: the right APK is served. Install is tapped; "Install unknown apps" is off, so the app
   explains and opens its settings page; the setting is turned on (appops) and the app continues
   to Android's own confirmation, which is accepted (once more if Android took the tap as a
   cancel, as it can before the dialog is drawn). N+1 must be installed, and when it starts
   it must find the file N wrote to the app's data (and offer nothing: it is the newest).

Usage: android-update-probe.py <apk N> <apk N+1> <out dir> [--settings-optional]
       android-update-probe.py --self-test   (notification prompt and find() checks; no adb)
"""
import hashlib
import html
import http.server
import json
import re
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

PKG = "to.synonym.pubkymusic"
PORT = 18480
OLD_CODE, NEW_CODE = 1000, 1001
OLD_NAME, NEW_NAME = "0.0.1-1", "0.0.1-2"
SELF_TEST = sys.argv[1:] == ["--self-test"]
if not SELF_TEST:
    apk_old, apk_new, out = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
    settings_optional = "--settings-optional" in sys.argv[4:]
    out.mkdir(parents=True, exist_ok=True)
served = []
state = {"tampered": True}


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def adb(*args, check=True, timeout=180):
    r = subprocess.run(["adb", *args], capture_output=True, text=True, timeout=timeout)
    if check and r.returncode != 0:
        raise RuntimeError(f"adb {' '.join(args)}: {r.stderr.strip() or r.stdout.strip()}")
    return r.stdout


def sh(*args, timeout=30, on_timeout=""):
    """An adb shell command whose failure is an answer, not an error."""
    try:
        r = subprocess.run(["adb", "shell", *args], capture_output=True, text=True, timeout=timeout)
        return r.stdout + r.stderr
    except subprocess.TimeoutExpired:
        return on_timeout


def save_diagnostics(name):
    for buf in ("crash", "system"):
        try:
            r = subprocess.run(["adb", "logcat", "-d", "-v", "time", "-b", buf], capture_output=True,
                               text=True, timeout=60)
            (out / f"{name}-{buf}.txt").write_text(r.stdout[-400000:])
        except subprocess.TimeoutExpired:
            pass


def settle(steady=45, limit=600):
    """Boot complete, the package service answers, and system_server kept its pid for `steady` s
    (the API 37 image restarts it once after boot; tools/android-ring-probe.py)."""
    adb("wait-for-device", check=False, timeout=300)
    deadline = time.time() + limit
    pid, since, pids = None, time.time(), []
    while time.time() < deadline:
        booted = sh("getprop", "sys.boot_completed").strip() == "1"
        now = sh("pidof", "system_server").strip() or None
        pm_ok = "package:/" in sh("pm", "path", "android")
        if now != pid:
            if now:
                pids.append(now)
            pid, since = now, time.time()
        if booted and pm_ok and pid and time.time() - since >= steady:
            log(f"system steady: system_server pid {pid} for {steady} s (pids seen {pids})")
            return
        time.sleep(3)
    save_diagnostics("settle")
    log(f"the system did not settle in {limit} s (system_server pids {pids}); going on")


def version_code():
    m = re.search(r"versionCode=(\d+)", sh("dumpsys", "package", PKG))
    return int(m.group(1)) if m else None


def install(apk, tries=4):
    for attempt in range(tries):
        try:
            adb("install", "-r", str(apk), timeout=600)
            if version_code() is not None:
                return
            raise RuntimeError("adb install returned, but the package is not there")
        except (RuntimeError, subprocess.TimeoutExpired) as e:
            log(f"install attempt {attempt + 1} failed: {e}")
            save_diagnostics(f"install{attempt + 1}")
            if attempt == tries - 1:
                raise
            time.sleep(10)
            settle(steady=30)


def build_feed(work):
    """latest.json as the release workflow writes it, for N+1."""
    dist = work / "dist"
    dist.mkdir()
    (dist / "pubky-music-linux-x86_64.AppImage").write_bytes(b"desktop bundle")
    (dist / "pubky-music-linux-x86_64.AppImage.sig").write_text("desktop signature\n")
    (dist / "pubky-music-android-universal.apk").write_bytes(apk_new.read_bytes())
    script = Path(__file__).parent / "release" / "updater-manifest.py"
    r = subprocess.run([sys.executable, "-I", str(script), str(dist), NEW_NAME, f"http://127.0.0.1:{PORT}",
                        str(NEW_CODE)], capture_output=True, text=True, check=True)
    feed = json.loads(r.stdout)
    (out / "latest.json").write_text(r.stdout)
    want = hashlib.sha256(apk_new.read_bytes()).hexdigest()
    assert feed["android"]["apks"]["universal"]["sha256"] == want, feed
    return r.stdout.encode()


class Fixture(http.server.BaseHTTPRequestHandler):
    feed = b""

    def do_GET(self):
        served.append({"path": self.path, "tampered": state["tampered"], "at": time.strftime("%H:%M:%S")})
        if self.path == "/latest.json":
            body, kind = self.feed, "application/json"
        elif self.path == "/pubky-music-android-universal.apk":
            body = apk_new.read_bytes()
            if state["tampered"]:
                # Another file than the one the feed names: one byte changed in the middle.
                i = len(body) // 2
                body = body[:i] + bytes([body[i] ^ 0xFF]) + body[i + 1:]
            kind = "application/vnd.android.package-archive"
        else:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("content-type", kind)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


# Android 17 writes the button in capitals ("DON’T ALLOW").
PROMPT = re.compile(r'text="(Don.t allow|Deny)"', re.I)
dump_said = ""


def permission_window(displays):
    """Whether Android's permission dialog has the focus in `dumpsys window displays`. A dump can
    still hold the dialog after the tap that closed it (android run 52947822766)."""
    return bool(re.search(r"\bmCurrentFocus=Window\{[^\n}]*\bpermissioncontroller/", displays))


def ui_nodes():
    """The nodes on screen now; none when uiautomator could not read it (never an older dump)."""
    global dump_said
    sh("rm", "-f", "/sdcard/ui.xml")
    dump_said = sh("uiautomator", "dump", "/sdcard/ui.xml", timeout=180, on_timeout="timed out").strip()
    if dump_said == "timed out":
        return []
    xml = adb("exec-out", "cat", "/sdcard/ui.xml", check=False)
    return re.findall(r"<node [^>]*>", xml)


def on_screen(nodes):
    """What a dump showed, for a failure's message."""
    if not nodes:
        return f"the screen could not be read (uiautomator: {dump_said[-200:]!r})"
    said = [html.unescape(v) for n in nodes for v in re.findall(r'\s(?:content-desc|text)="([^"]+)"', n)]
    return "on screen: " + (" / ".join(said)[:600] or "no text")


def center(node):
    m = re.search(r'bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"', node)
    x1, y1, x2, y2 = map(int, m.groups())
    return (x1 + x2) // 2, (y1 + y2) // 2


def find(pred, timeout, what):
    deadline, nodes = time.time() + timeout, []
    while time.time() < deadline:
        nodes = ui_nodes()
        # Android 13+'s notification prompt, whenever it shows, is refused.
        deny = next((n for n in nodes if PROMPT.search(n)), None)
        if deny:
            if not permission_window(adb("shell", "dumpsys", "window", "displays")):
                log("the notification prompt in the dump is not on the screen: not tapped")
                time.sleep(1)
                continue
            adb("shell", "input", "tap", *map(str, center(deny)))
            log("notifications refused")
            time.sleep(1)
            continue
        # Another app's "isn't responding" dialog over the app: the dump then holds only that
        # dialog. The launcher is closed (waiting for it does not help: see not_responding in
        # android-endpoint.py), any other app is waited for. The app's own ANR is a failure, never
        # waited out.
        anr = next((n for n in nodes if re.search(r"isn\S{0,6}t responding", n)), None)
        if anr:
            title = re.search(r'text="([^"]*)"', anr).group(1)
            if re.search(r"odeion|pubky", title, re.I):
                shot("app-not-responding")
                raise RuntimeError(f"the app itself is not responding ({title!r})")
            wait = next((n for n in nodes if re.search(r'resource-id="android:id/aerr_wait"|text="Wait"', n)), None)
            close = next((n for n in nodes if re.search(r'resource-id="android:id/aerr_close"|text="Close app"', n)), None)
            launcher = close if re.search(r"\blauncher", title, re.I) else None
            if launcher or wait:
                adb("shell", "input", "tap", *map(str, center(launcher or wait)))
                log(f"a system app was not responding ({title!r}): tapped {'Close app' if launcher else 'Wait'}")
                time.sleep(2)
                continue
        hit = next((n for n in nodes if pred(n)), None)
        if hit:
            return hit
        time.sleep(2)
    shot(f"missing-{re.sub(r'[^a-z0-9]+', '-', what.lower())}")
    raise RuntimeError(f"timed out waiting for {what}; {on_screen(nodes)}")


def tap(node, what):
    x, y = center(node)
    adb("shell", "input", "tap", str(x), str(y))
    log(f"tapped {what} at {x},{y}")


def shot(name):
    png = subprocess.run(["adb", "exec-out", "screencap", "-p"], capture_output=True, timeout=60).stdout
    (out / f"{name}.png").write_bytes(png)


def text_is(*words):
    pat = re.compile(r'text="(' + "|".join(re.escape(w) for w in words) + r')"', re.I)
    return lambda n: bool(pat.search(n))


def named(*words):
    """A node of the page (or a dialog) with exactly this text or name."""
    return lambda n: any(html.unescape(v) in words for v in re.findall(r'\s(?:content-desc|text)="([^"]*)"', n))


def press(words, what, scroll=False, timeout=90):
    """Tap a control of the page once it stands still, scrolled above the mini player if need be."""
    w, h = map(int, re.search(r"(\d+)x(\d+)", adb("shell", "wm", "size")).groups())
    deadline, last = time.time() + timeout, None
    while time.time() < deadline:
        at = center(find(named(*words), max(1, deadline - time.time()), what))
        if at != (0, 0) and (not scroll or h * 0.12 < at[1] < h * 0.8):
            if at == last:
                adb("shell", "input", "tap", str(at[0]), str(at[1]))
                log(f"pressed {what} at {at[0]},{at[1]}")
                return
            last = at
            time.sleep(1)
        else:
            last = None
            adb("shell", "input", "swipe", str(w // 2), str(int(h * 0.65)), str(w // 2), str(int(h * 0.4)), "400")
            time.sleep(1)
    shot("missing-press")
    raise RuntimeError(f"{what} never stood still in view")


def launch():
    adb("shell", "monkey", "-p", PKG, "-c", "android.intent.category.LAUNCHER", "1")


def main():
    work = Path(tempfile.mkdtemp())
    Fixture.feed = build_feed(work)
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Fixture)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    api = adb("shell", "getprop", "ro.build.version.sdk").strip()
    release = adb("shell", "getprop", "ro.build.version.release").strip()
    log(f"Android {release} (API {api})")
    settle()
    install(apk_old)
    adb("reverse", f"tcp:{PORT}", f"tcp:{PORT}")
    report = {"android": release, "api": api, "steps": {}}
    failures = []
    logfile = out / "logcat.txt"
    adb("logcat", "-c")
    lc = subprocess.Popen(["adb", "logcat", "-v", "time", "pubky-music:V", "PackageInstaller:V",
                           "AndroidRuntime:E", "ActivityManager:I", "*:S"],
                          stdout=open(logfile, "w"), stderr=subprocess.STDOUT)

    def logtext():
        return logfile.read_text(errors="replace")

    def wait_log(pattern, timeout):
        deadline = time.time() + timeout
        while time.time() < deadline:
            m = re.search(pattern, logtext())
            if m:
                return m
            time.sleep(2)
        return None

    def probes():
        found = []
        for line in logtext().splitlines():
            i = line.find("UPDATEPROBE {")
            if i >= 0:
                try:
                    found.append(json.loads(line[i + len("UPDATEPROBE "):]))
                except json.JSONDecodeError:
                    pass
        return found

    question = f"Odeion {NEW_NAME} is available (this is {OLD_NAME})."

    def confirm_update(name="2-confirm"):
        """Tap Android's Update once the dialog has settled: the same bounds in two dumps 2 s apart."""
        def pred(n):
            return ("packageinstaller" in n and 'enabled="true"' in n
                    and re.search(r'text="(Update|Install|UPDATE|INSTALL)"', n))
        node = find(pred, 240, "Android's install confirmation")
        for _ in range(10):
            time.sleep(2)
            again = find(pred, 60, "Android's install confirmation (again)")
            if center(again) == center(node):
                break
            node = again
        else:
            log("Android's confirmation kept moving for 20 s; tapping where it is now")
        shot(name)
        tap(again, "Android's Update")
    try:
        # 1. tampered
        if version_code() != OLD_CODE:
            failures.append(f"build N installed as versionCode {version_code()}, not {OLD_CODE}")
        launch()
        node = find(lambda n: question in n, 300, "the update question")
        shot("1-question")
        report["steps"]["question"] = re.search(r'text="([^"]*)"', node).group(1)
        tap(find(text_is("Install"), 30, "Install"), "Install")
        refused = wait_log(r"updates: not installed: .*SHA-256", 240)
        shot("1-refused")
        report["steps"]["tampered_refused"] = bool(refused)
        if not refused:
            failures.append("tampered: the app did not refuse the download (no SHA-256 refusal in logcat)")
        if "handed to the installer" in logtext() or "checked; handing it to Android" in logtext():
            failures.append("tampered: the app handed the download to Android")
        if not any(s["path"].endswith(".apk") and s["tampered"] for s in served):
            failures.append("tampered: the app never downloaded the APK")
        time.sleep(10)
        report["steps"]["tampered_version_code"] = version_code()
        if version_code() != OLD_CODE:
            failures.append(f"tampered: versionCode is {version_code()} afterwards, not {OLD_CODE}")
        first = probes()
        report["steps"]["first_run_probe"] = first[:1]
        if not first or first[0].get("marker") is not None:
            failures.append(f"first run: expected no marker yet, got {first[:1]}")

        # 1b. a page that asks for the install all the time, with no press
        def downloads():
            return sum(1 for s in served if s["path"].endswith(".apk"))

        def wait_count(pattern, n, timeout):
            deadline = time.time() + timeout
            while time.time() < deadline and len(re.findall(pattern, logtext())) < n:
                time.sleep(2)
            return len(re.findall(pattern, logtext()))

        refused_page = wait_count(r"a page's install is not begun: NoInstall", 4, 90)
        report["steps"]["hostile_page"] = {"refused": refused_page, "downloads": downloads()}
        if refused_page < 4:
            failures.append(f"hostile page: only {refused_page} refusals without a press (the page did not ask?)")
        if downloads() != 1 or "install asked for in Settings" in logtext():
            failures.append(f"hostile page: {downloads()} downloads, not the one the person asked for")

        # 1c. the button in Settings: a real press gets through, the permission comes first
        time.sleep(8)  # (the page above has stopped)
        press(["You, settings and Log out"], "You (without a node it opens Settings)")
        press(["This device"], "This device")
        find(named(f"Version {NEW_NAME} couldn’t be downloaded."), 90, "the failed download in Settings")
        find(named(f"Version {OLD_NAME}"), 30, "the app's version in Settings")
        press(["Try again"], "Try again in Settings", scroll=True)
        node = find(text_is("Not now"), 90, "the question for Install unknown apps, from Settings")
        shot("1-settings-allow-first")
        report["steps"]["settings_press"] = {"downloads_before_allowed": downloads()}
        if downloads() != 1:
            failures.append("Settings: the app downloaded before it was allowed to install")
        tap(node, "Not now")
        find(named("Odeion was not updated: installing apps from Odeion is not allowed."), 60, "why, in Settings")
        shot("1-settings-not-allowed")
        sh("appops", "set", PKG, "REQUEST_INSTALL_PACKAGES", "allow")
        press(["Try again"], "Try again in Settings, allowed", scroll=True)
        again = wait_count(r"updates: not installed: .*SHA-256", 2, 240)
        find(named(f"Version {NEW_NAME} couldn’t be downloaded."), 60, "the refused download in Settings")
        shot("1-settings-refused")
        report["steps"]["settings_press"].update({"downloads": downloads(), "tampered_refused": again >= 2})
        if again < 2 or downloads() != 2:
            failures.append(f"Settings: the press did not download and refuse once ({downloads()} downloads)")
        if "handed to the installer" in logtext() or version_code() != OLD_CODE:
            failures.append("Settings: the tampered download reached Android")
        sh("appops", "set", PKG, "REQUEST_INSTALL_PACKAGES", "default")

        # 2. the real update
        state["tampered"] = False
        adb("shell", "am", "force-stop", PKG)
        time.sleep(2)
        launch()
        find(lambda n: question in n, 300, "the update question again")
        tap(find(text_is("Install"), 30, "Install"), "Install")
        node = find(text_is("Open settings"), 240, "the explanation for Install unknown apps")
        shot("2-allow-explained")
        tap(node, "Open settings")
        time.sleep(4)
        focus = sh("dumpsys", "window", timeout=60)
        focus = "\n".join(l.strip() for l in focus.splitlines() if "mCurrentFocus" in l or "mFocusedApp" in l)
        shot("2-settings")
        opened = "settings" in focus.lower() or "ManageAppExternalSources" in focus
        report["steps"]["settings_opened"] = {"opened": opened, "focus": focus}
        if not opened and not settings_optional:
            failures.append(f"Install unknown apps: its settings page did not open ({focus!r})")
        sh("appops", "set", PKG, "REQUEST_INSTALL_PACKAGES", "allow")
        log("Install unknown apps: allowed for the app (appops)")
        if opened:
            adb("shell", "input", "keyevent", "KEYCODE_BACK")
        confirm_update()
        deadline = time.time() + 240
        while time.time() < deadline and version_code() != NEW_CODE:
            aborted = logtext().count("INSTALL_FAILED_ABORTED")
            if aborted >= 2:
                failures.append("update: Android counted the confirm tap as a cancel twice (INSTALL_FAILED_ABORTED)")
                break
            if aborted and not report["steps"].get("confirm_retry"):
                # Seen on a slow runner: the dialog's button was in the dump before it was drawn, and
                # Android counted the tap as a cancel. Ask once more; a second cancel fails the step.
                report["steps"]["confirm_retry"] = True
                log("Android counted the tap as a cancel (INSTALL_FAILED_ABORTED); asking once more")
                shot("2-cancelled")
                adb("shell", "am", "force-stop", PKG)
                time.sleep(2)
                launch()
                find(lambda n: question in n, 300, "the update question after the cancel")
                tap(find(text_is("Install"), 30, "Install"), "Install")
                confirm_update("2-confirm-again")
                deadline = time.time() + 240
            time.sleep(3)
        report["steps"]["updated_version_code"] = version_code()
        if version_code() != NEW_CODE:
            failures.append(f"update: versionCode is {version_code()}, not {NEW_CODE}")
        else:
            launch()
            if not wait_log(rf'UPDATEPROBE \{{"installed":{NEW_CODE}', 180):
                failures.append("update: build N+1 did not start (no UPDATEPROBE from it)")
            after = [p for p in probes() if p.get("installed") == NEW_CODE]
            report["steps"]["after_update_probe"] = after[:1]
            if not after or after[0].get("marker") != f"written by versionCode {OLD_CODE}":
                failures.append(f"update: the app's data did not survive: {after[:1]}")
            if not wait_log(r"this is the newest version", 120):
                failures.append("update: build N+1 did not find itself the newest")
            shot("3-after")
    except Exception as e:  # noqa: BLE001 (reported with the evidence)
        failures.append(f"harness: {e}")
    finally:
        time.sleep(1)
        lc.terminate()
        save_diagnostics("end")
        srv.shutdown()
    report["served"] = served
    report["failures"] = failures
    (out / "update-probe.json").write_text(json.dumps(report, indent=1))
    print(json.dumps(report, indent=1))
    for f in failures:
        log("FAIL " + f)
    if failures:
        sys.exit(1)
    log("ok: a tampered download is refused; the update installs over the app and keeps its data")


def self_test():
    """find() with stubbed adb/sh: "Don't allow" is tapped only while the dialog has focus."""
    dialog = '<node index="0" text="Don\u2019t allow" resource-id="com.android.permissioncontroller:id/permission_deny_button" package="com.google.android.permissioncontroller" bounds="[48,383][272,439]" />'
    target = '<node index="0" text="Install" resource-id="android:id/button1" package="to.synonym.pubkymusic" bounds="[200,400][300,440]" />'
    asking = "  mCurrentFocus=Window{b2bed1b u0 com.google.android.permissioncontroller/com.android.permissioncontroller.permission.ui.GrantPermissionsActivity}\n"
    app_focus = f"  mCurrentFocus=Window{{a844148 u0 {PKG}/{PKG}.MainActivity}}\n"

    def run_find(screens, timeout=10):
        taps, now, at = [], [0.0], [-1]

        def fake_sh(*args, **kwargs):
            if args[:2] == ("uiautomator", "dump"):
                at[0] = min(at[0] + 1, len(screens) - 1)
                return "UI hierchary dumped to: /sdcard/ui.xml"
            return ""

        def fake_adb(*args, **kwargs):
            if args[:2] == ("exec-out", "cat"):
                return screens[at[0]][0]
            if args[:3] == ("shell", "dumpsys", "window"):
                return screens[at[0]][1]
            if args[:3] == ("shell", "input", "tap"):
                taps.append(args[3:])
            return ""

        def fake_sleep(s):
            now[0] += s

        g = globals()
        real = (g["adb"], g["sh"], g["shot"], g["log"], time.time, time.sleep)
        g["adb"], g["sh"], g["shot"], g["log"] = fake_adb, fake_sh, (lambda n: None), (lambda m: None)
        time.time, time.sleep = (lambda: now[0]), fake_sleep
        try:
            hit = find(text_is("Install"), timeout, "Install")
            return len(taps), hit
        finally:
            g["adb"], g["sh"], g["shot"], g["log"], time.time, time.sleep = real

    taps, hit = run_find([(dialog, asking), (dialog, app_focus), (target, app_focus)])
    assert taps == 1 and 'text="Install"' in hit, f"stale dump tapped again (taps={taps}, hit={hit})"
    taps, hit = run_find([(dialog, asking), (dialog, asking), (target, app_focus)])
    assert taps == 2 and 'text="Install"' in hit, f"open prompt not tapped again (taps={taps}, hit={hit})"
    taps, hit = run_find([(dialog, asking)] + [(dialog, app_focus)] * 4 + [(target, app_focus)])
    assert taps == 1 and 'text="Install"' in hit, (taps, hit)
    timed_out = False
    try:
        run_find([(dialog, app_focus)], timeout=3)
    except RuntimeError as e:
        timed_out = "timed out waiting for Install" in str(e)
    assert timed_out, "stale dump did not time out when dialog never cleared"
    assert permission_window(asking.replace("com.google.android.permissioncontroller/", "com.android.permissioncontroller/"))
    assert not permission_window("  mCurrentFocus=null\n")
    assert not permission_window(app_focus)
    print("android-update-probe self-test: ok")


if __name__ == "__main__":
    if SELF_TEST:
        self_test()
    else:
        main()
