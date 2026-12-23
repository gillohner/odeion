#!/usr/bin/env python3
"""The Pubky Ring sign-in transport, inside the app on an Android emulator (CI:
android.yml, ring transport).

The APK is built with the `ring-transport-probe` feature (crates/pm-desktop/src/ring_probe.rs):
right after the app sets up its TLS verifier it routes requests the way the Ring grant exchange
does and logs one `RINGPROBE {json}` line per step. This script serves the fixture homeserver's
ICANN endpoint on the runner (HTTPS on localhost, a CA made for this run), makes it the phone's
`localhost:18443` with `adb reverse`, starts the app and checks:

- fixture: with a cached, signed PKARR packet whose direct endpoint refuses and whose ICANN
  endpoint answers, `GET /info` and `POST /auth/grant/session` go to the ICANN endpoint, and the
  grant request reaches it exactly once. A request sent to the raw key (PubkyTLS) instead is the
  reported failure ("error sending request for url (https://<key>/auth/grant/session)").
- public homeserver (the one in the report): when a lookup finds both endpoints and the direct
  one does not answer, the default client must not pick the raw key either.

Usage: android-ring-probe.py <apk> <fixture dir with ca.pem, leaf.pem, leaf.key> <out dir>
"""
import http.server
import json
import os
import re
import ssl
import subprocess
import sys
import threading
import time
from pathlib import Path

PKG = "to.synonym.pubkymusic"
# The public homeserver ring_probe.rs looks up (PUBLIC_HOMESERVER there)
PUBLIC_KEY = "p815irkx17jo489ba9ym56kb5zmcuf385w88jz8ncq5b38t7k1ay"
PORT = 18443
apk, fixture_dir, out = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=True)
seen = []


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def adb(*args, check=True, timeout=180):
    r = subprocess.run(["adb", *args], capture_output=True, text=True, timeout=timeout)
    if check and r.returncode != 0:
        raise RuntimeError(f"adb {' '.join(args)}: {r.stderr.strip() or r.stdout.strip()}")
    return r.stdout


def sh(*args, timeout=30):
    """An adb shell command whose failure is an answer, not an error."""
    try:
        r = subprocess.run(["adb", "shell", *args], capture_output=True, text=True, timeout=timeout)
        return r.stdout + r.stderr
    except subprocess.TimeoutExpired:
        return ""


def save_diagnostics(name):
    """The crash and system buffers, so a harness failure on a new image has its cause."""
    for buf in ("crash", "system"):
        try:
            r = subprocess.run(["adb", "logcat", "-d", "-v", "time", "-b", buf], capture_output=True,
                               text=True, timeout=60)
            (out / f"{name}-{buf}.txt").write_text(r.stdout[-400000:])
        except subprocess.TimeoutExpired:
            pass


def settle(steady=45, limit=600):
    """Wait until boot is complete, the package service answers and system_server has kept the
    same pid for `steady` seconds."""
    adb("wait-for-device", check=False, timeout=300)
    deadline = time.time() + limit
    pid, since, pids = None, time.time(), []
    while time.time() < deadline:
        booted = sh("getprop", "sys.boot_completed").strip() == "1"
        now = sh("pidof", "system_server").strip() or None
        pm_ok = "package:android" in sh("pm", "path", "android")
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


def installed():
    return "package:" in sh("pm", "path", PKG)


def install(tries=4):
    for attempt in range(tries):
        try:
            adb("install", "-r", apk, timeout=600)
            if installed():
                return
            raise RuntimeError("adb install returned, but pm path does not list the app")
        except (RuntimeError, subprocess.TimeoutExpired) as e:
            log(f"install attempt {attempt + 1} failed: {e}")
            save_diagnostics(f"install{attempt + 1}")
            if attempt == tries - 1:
                raise
            time.sleep(10)
            settle(steady=30)


def wait_for_network(limit=300):
    """The emulator's network comes up after boot: start the app only once it is validated or a
    name resolves (ICMP can be missing on newer emulator networking, so either counts)."""
    deadline = time.time() + limit
    kicked = False
    while time.time() < deadline:
        conn = sh("dumpsys", "connectivity")
        if "&VALIDATED" in conn:
            log("network validated (dumpsys connectivity)")
            return
        if "1 received" in sh("ping", "-c", "1", "-W", "2", "pkarr.pubky.app", timeout=10):
            log("network: pkarr.pubky.app answers ping")
            return
        if not kicked and time.time() > deadline - limit / 2:
            log("no network yet: enabling wifi and data, airplane mode off")
            sh("cmd", "connectivity", "airplane-mode", "disable")
            sh("svc", "wifi", "enable")
            sh("svc", "data", "enable")
            kicked = True
        time.sleep(3)
    log(f"the emulator has no network after {limit} s")
    (out / "connectivity.txt").write_text(sh("dumpsys", "connectivity", timeout=60))


class Fixture(http.server.BaseHTTPRequestHandler):
    """The fixture homeserver's ICANN endpoint: answers /info, refuses every grant."""

    def _record(self):
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        seen.append({"method": self.command, "path": self.path, "host": self.headers.get("host"),
                     "pubky_host": self.headers.get("pubky-host")})

    def _send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._record()
        if self.path == "/info":
            self._send(200, {"public_key": "fixture", "features": []})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        self._record()
        # Never a session: the probe only checks where the grant goes.
        self._send(400, {"error": "fixture: grants are not accepted here"})

    def log_message(self, *a):
        pass


def serve():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Fixture)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(fixture_dir / "leaf.pem", fixture_dir / "leaf.key")
    srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def probe_lines(text):
    steps = {}
    for line in text.splitlines():
        i = line.find("RINGPROBE {")
        if i < 0:
            continue
        try:
            v = json.loads(line[i + len("RINGPROBE "):])
        except json.JSONDecodeError:
            continue
        steps[v.get("step")] = v
    return steps


def main():
    serve()
    api = adb("shell", "getprop", "ro.build.version.sdk").strip()
    release = adb("shell", "getprop", "ro.build.version.release").strip()
    log(f"Android {release} (API {api})")
    # The API 37 image reports boot_completed while system_server is still settling: early
    # installs fail ("device offline", "Failure calling service package: Broken pipe") and
    # system_server can restart once, which loses an install made before it. So wait until the
    # system is steady, install, and check the app is still there right before it starts.
    settle()
    adb("reverse", f"tcp:{PORT}", f"tcp:{PORT}")
    install()
    wait_for_network()
    if not installed():
        log("the app is gone after the system settled (system_server restarted): installing again")
        settle()
        install()
    adb("reverse", f"tcp:{PORT}", f"tcp:{PORT}")
    adb("logcat", "-c")
    logfile = out / "logcat.txt"
    lc = subprocess.Popen(["adb", "logcat", "-v", "time", "pubky-music:V", "AndroidRuntime:E", "ActivityManager:I", "*:S"],
                          stdout=open(logfile, "w"), stderr=subprocess.STDOUT)
    states = {}

    def wait_for(step, timeout):
        deadline = time.time() + timeout
        while time.time() < deadline:
            steps = probe_lines(logfile.read_text(errors="replace"))
            if step in steps:
                return steps
            time.sleep(2)
        return probe_lines(logfile.read_text(errors="replace"))

    def process_state():
        text = adb("shell", "dumpsys", "activity", "processes", PKG, check=False)
        keep = [l.strip() for l in text.splitlines() if any(k in l.lower() for k in ("frozen", "procstate", "cached", "oom adj", "setprocstate"))]
        return keep[:12]

    deep_link = {}

    def open_link(link):
        """Opens a link as a browser would; whether `am` says it was taken. (One quoted command: the
        device's shell would cut an unquoted link at its first `&`.)"""
        out = sh(f"am start -W -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d '{link}'", timeout=60)
        return "Status:" in out and "Error" not in out

    def activity_state():
        dumpsys = sh("dumpsys", "activity", "activities", timeout=30)
        ids = sorted(set(re.findall(
            r"ActivityRecord\{([0-9a-fA-F]+)\s+u\d+\s+" + re.escape(PKG) + r"/\.MainActivity\b",
            dumpsys,
        )))
        resumed = any(
            PKG + "/.MainActivity" in line
            for line in dumpsys.splitlines()
            if "ResumedActivity" in line or "mResumedActivity" in line or "topResumedActivity" in line
        )
        return ids, resumed

    try:
        launch = ["shell", "monkey", "-p", PKG, "-c", "android.intent.category.LAUNCHER", "1"]
        try:
            adb(*launch)
        except RuntimeError as e:
            log(f"launch failed ({e}); settling, checking the install and trying once more")
            save_diagnostics("launch")
            settle(steady=30)
            if not installed():
                install()
            adb(*launch)
        steps = wait_for("phase1_done", 420)
        if "phase1_done" in steps:
            # As when the user switches to Ring to approve: the app goes to the background.
            adb("shell", "input", "keyevent", "KEYCODE_HOME")
            time.sleep(45)
            states["background_45s"] = process_state()
            time.sleep(55)
            states["background_100s"] = process_state()
            adb(*launch)
            steps = wait_for("done", 300)
        if "done" in steps:
            before_ids, before_resumed = activity_state()
            adb("shell", "input", "keyevent", "KEYCODE_HOME")
            # (a dump that lists the activity, but not in front: an empty one says nothing. A launcher
            # that was busy gets HOME once more)
            left_front = False
            for n in range(40):
                ids_now, r_now = activity_state()
                if ids_now and not r_now:
                    left_front = True
                    break
                if n == 20:
                    adb("shell", "input", "keyevent", "KEYCODE_HOME")
                time.sleep(0.5)
            done_taken = open_link("odeion://ring/done")
            after_ids, after_resumed = [], False
            for _ in range(30):
                after_ids, after_resumed = activity_state()
                if after_resumed:
                    break
                time.sleep(0.5)
            canary = "RING_CANARY_DO_NOT_LOG"
            error_taken = open_link(f"odeion://ring/error?errorCode=TEST&errorMessage={canary}")
            time.sleep(1.5)
            err_ids, err_resumed = activity_state()
            # Everything the app's own process logged, under any tag
            pid = sh("pidof", PKG).split()
            app_log = sh("logcat", "-d", f"--pid={pid[0]}", timeout=60) if pid else ""
            deep_link = {
                "left_front": left_front,
                "done_taken": done_taken,
                "error_taken": error_taken,
                "app_log_lines": len(app_log.splitlines()),
                "canary_logged": canary in app_log,
                "before_ids": before_ids,
                "before_resumed": before_resumed,
                "after_ids": after_ids,
                "after_resumed": after_resumed,
                "err_ids": err_ids,
                "err_resumed": err_resumed,
                "canary": canary,
            }
    finally:
        time.sleep(1)
        lc.terminate()
        save_diagnostics("end")
    report = {"android": release, "api": api, "steps": steps, "fixture_requests": seen,
              "process_states": states, "deep_link": deep_link}
    (out / "ring-probe.json").write_text(json.dumps(report, indent=1))
    print(json.dumps(report, indent=1))

    failures = []
    if "done" not in steps:
        failures.append("the probe did not finish (see logcat.txt)")
    fx = steps.get("fixture", {})
    for name in ("info", "grant"):
        r = fx.get(name) or {}
        if r.get("host") != "localhost":
            failures.append(f"fixture {name}: sent to {r.get('sent_to') or r.get('error')!r}, "
                            f"not the ICANN endpoint localhost:{PORT} (direct refused)")
    grants = [s for s in seen if s["method"] == "POST" and s["path"] == "/auth/grant/session"]
    if len(grants) != 1:
        failures.append(f"fixture: the grant reached the ICANN endpoint {len(grants)} times, not once")

    direct = steps.get("direct_tcp", {})
    default = steps.get("resolve_default", {})
    def eps(step):
        return ((steps.get(step, {}).get("lookup") or {}).get("endpoints") or {}).get("endpoints") or []

    found_icann = any(ep.get("domain") for s in ("resolve_relays", "resolve_dht", "resolve_default") for ep in eps(s))
    ret = steps.get("after_return", {})
    # The background step itself is a diagnostic: Android 15+ gives a backgrounded app no network,
    # so a request made then cannot work (after_background.plain_get shows it). What must hold is
    # that the sign-in's grant exchange does not run then: exchange_on_approval.
    ex = steps.get("exchange_on_approval", {})
    if "exchange_on_approval" not in steps:
        failures.append("the probe made no exchange_on_approval step")
    # after_return.held (a client that resolved in the background) is SDK evidence only: pubky
    # 0.16.2 keeps the raw-key choice of an empty lookup for 60 s; the app no longer resolves while
    # away, and held_clean (unused in the background) must work.
    # A relay listener that died while away is listened to again, not the end of the sign-in.
    rr = steps.get("relay_restore", {})
    if rr.get("outcome") != "waiting":
        failures.append(f"relay_restore: the app's wait ended instead of listening again: {rr}")
    # Where the public homeserver's requests went. Runs 42397028826, 42379674214 and 42547730723 sent
    # some to `localhost` (logcat: "ICANN fallback to localhost" for this key) while the newest record
    # names homeserver.riginode.xyz: the client had decided on an older signed record of the
    # homeserver's (2026-10-29, `decided_on`, read from its cache right after the request), which names
    # localhost. pkarr's CacheFirst lookup on an empty cache keeps the first record a relay or DHT node
    # answers with. The sign-in now asks for the newest record network-first before any request routes
    # on it (`freshened`, pm_pubky::records), on each of the three clients below, so every one of them
    # must decide on the record its own refresh found (or a newer one) and send to the host it names.
    # Each against its own refresh: the homeserver may publish a newer record later in the run, which
    # an earlier, rightly routed request could not have used (`newest` is reported, not compared).
    clean = ret.get("held_clean") or {}
    stamps = [((st.get("lookup") or {}).get("packet") or {}).get("timestamp_us") for st in steps.values() if isinstance(st, dict)]
    stamps += [((c.get("lookup") or {}).get("packet") or {}).get("timestamp_us") for c in ret.values() if isinstance(c, dict)]
    def freshened_stamps(step):
        for r in ((step.get("freshened") or {}).get("records") or []):
            yield r.get("timestamp_us")
    stamps += [t for st in (default, ex, clean) for t in freshened_stamps(st)]
    newest = max((t for t in stamps if isinstance(t, int)), default=None)
    for name, step in (("default client", default),
                       ("grant exchange after Ring's approval came in while away", ex),
                       ("unused held client back in the foreground", clean)):
        info = step.get("info") or {}
        decided = step.get("decided_on") or {}
        fresh = step.get("freshened") or {}
        host = info.get("host")
        if found_icann and direct.get("reachable") is False and host != "homeserver.riginode.xyz":
            failures.append(f"public homeserver, {name}: direct endpoint unreachable and an ICANN endpoint exists, but it sent "
                            f"to {info.get('sent_to')!r} ({info.get('outcome') or info.get('error')}); decided on {decided}, "
                            f"freshened {fresh}, newest record found {newest}")
        own = max((t for t in freshened_stamps(step) if isinstance(t, int)), default=None)
        if own is not None and isinstance(decided.get("timestamp_us"), int) and decided["timestamp_us"] < own:
            failures.append(f"public homeserver, {name}: decided on an older record ({decided}) than its own refresh "
                            f"found ({own}; newest in the run {newest}); freshened {fresh}")
        records = (fresh.get("records") or [])
        # Every client took the sign-in's step, and the network answered it
        if len(records) != 1 or records[0].get("from") != "network":
            failures.append(f"public homeserver, {name}: the network-first lookup didn't answer from the network ({fresh})")
    if not found_icann:
        failures.append("public homeserver: no lookup (relays, DHT, default) found its ICANN endpoint "
                        f"(relays: {steps.get('resolve_relays', {}).get('lookup')}, "
                        f"DHT: {steps.get('resolve_dht', {}).get('lookup')}, relay TLS: {steps.get('relay_tls')})")
    if deep_link:
        if len(deep_link["before_ids"]) != 1 or not deep_link["before_resumed"]:
            failures.append(f"deep link: expected one resumed MainActivity before HOME ({deep_link})")
        if not deep_link["left_front"]:
            failures.append(f"deep link: the app never left the front after HOME, so the links prove nothing ({deep_link})")
        if not deep_link["done_taken"] or not deep_link["error_taken"]:
            failures.append(f"deep link: Android did not take an odeion://ring link ({deep_link})")
        if not deep_link["after_resumed"]:
            failures.append(f"deep link: odeion://ring/done did not bring MainActivity to the front ({deep_link})")
        if deep_link["after_ids"] != deep_link["before_ids"] or len(deep_link["after_ids"]) != 1:
            failures.append(f"deep link: odeion://ring/done opened a second activity ({deep_link})")
        if not deep_link["err_resumed"] or deep_link["err_ids"] != deep_link["before_ids"]:
            failures.append(f"deep link: odeion://ring/error broke MainActivity ({deep_link})")
        if not deep_link["app_log_lines"]:
            failures.append("deep link: the app's own log could not be read")
        if deep_link["canary_logged"] or deep_link["canary"] in logfile.read_text(errors="replace"):
            failures.append("deep link: errorMessage from odeion://ring/error reached logcat")
    elif "done" in steps:
        failures.append("deep link check did not run")
    for f in failures:
        log("FAIL " + f)
    if failures:
        sys.exit(1)
    log("ok: the grant exchange takes the ICANN endpoint when the direct one refuses")


main()
