#!/usr/bin/env python3
"""Local regression checks for the emulator fixture's transport and acceptance gates.

No device, APK, node, credentials or Rust build needed. Subprocesses stand in for adb;
negative controls ensure a reachable but unauthenticated fixture cannot be accepted.
"""
import contextlib
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("android_endpoint", Path(__file__).with_name("android-endpoint.py"))
ep = importlib.util.module_from_spec(spec)
with patch.object(sys, "argv", ["android-endpoint.py", "fixture.apk", "fixture-node", "/unused"]):
    spec.loader.exec_module(ep)

bg_spec = importlib.util.spec_from_file_location("android_background_probe", Path(__file__).with_name("android-background-probe.py"))
bg = importlib.util.module_from_spec(bg_spec)
with patch.object(sys, "argv", ["android-background-probe.py", "fixture.apk", "fixture-node", "/unused"]):
    bg_spec.loader.exec_module(bg)


class TransportTests(unittest.TestCase):
    def setUp(self):
        self.route = "10.0.2.2 dev wlan0 src 10.0.2.16 uid 2000\n"
        self.reverse_state = patch.object(ep, "reverse_installed", False)
        self.reverse_state.start()
        self.addCleanup(self.reverse_state.stop)

    def guest_process(self, script):
        """An actual pipe-backed child, standing in for adb/nc; no sockets or device."""
        popen = subprocess.Popen
        return patch.object(ep.subprocess, "Popen", side_effect=lambda *_, **kw:
                            popen([sys.executable, "-c", script], **kw))

    def test_guest_probe_uses_no_credentials_and_keeps_only_status(self):
        script = '''import sys
request = b"".join(sys.stdin.buffer.readline() for _ in range(4))
assert request.startswith(b"GET /v1/info HTTP/1.1\\r\\n")
assert b"authorization" not in request.lower()
assert b"Host: 127.0.0.1:17788\\r\\n" in request
print("HTTP/1.1 401 Unauthorized\\r\\n\\r\\nprivate response", flush=True)
'''
        with self.guest_process(script) as run:
            self.assertEqual(ep.guest_http_status("127.0.0.1", 17788), "401")
        self.assertEqual(run.call_args.args[0][-2:], ["127.0.0.1", "17788"])

    def test_guest_stdin_stays_open_until_the_reply(self):
        # Model adb reverse's teardown on EOF. subprocess.run(input=...) closes stdin,
        # so the old preflight deterministically loses the reply from this same child.
        script = '''import os, select, sys
request = b""
while not request.endswith(b"\\r\\n\\r\\n"):
    request += os.read(0, 1)
if not select.select([0], [], [], .1)[0]:
    print("HTTP/1.1 401 Unauthorized\\r\\n\\r\\n", flush=True)
'''
        old = subprocess.run([sys.executable, "-c", script], input="GET /v1/info HTTP/1.1\r\n\r\n",
                             capture_output=True, text=True, timeout=3)
        self.assertEqual(old.stdout, "", "negative control: EOF destroys the reply")
        with self.guest_process(script):
            self.assertEqual(ep.guest_http_status("127.0.0.1", 17788), "401")

    def test_guest_probe_distinguishes_failures_without_response_disclosure(self):
        for script, expected in [
            ('print("not HTTP: private response")', "no HTTP response"),
            ('import sys; print("private error", file=sys.stderr); sys.exit(1)', "exit 1"),
            ('print("HTTP/1.0 503 Unavailable\\r\\n\\r\\n")', "503"),
        ]:
            with self.subTest(expected=expected), self.guest_process(script):
                self.assertEqual(ep.guest_http_status("127.0.0.1", 17788), expected)
        with self.guest_process('import time; time.sleep(30)'), \
                patch.object(ep.time, "monotonic", side_effect=[0, 11]):
            self.assertEqual(ep.guest_http_status("127.0.0.1", 17788), "timeout")

    def test_explicit_transport_requires_401_even_if_host_alias_fails(self):
        with patch.object(ep, "NODE", "http://127.0.0.1:7799"), \
                patch.object(ep, "adb", return_value=self.route) as adb, patch.object(ep, "log") as log, \
                patch.object(ep, "guest_http_status", side_effect=["timeout", "401"]) as probe:
            self.assertEqual(ep.prepare_node_transport(), "10.0.2.16:17788")
        adb.assert_any_call("reverse", "--no-rebind", "tcp:17788", "tcp:7799")
        self.assertEqual(probe.call_args_list[-1].args, ("10.0.2.16", 17788))
        self.assertIn("timeout", log.call_args_list[0].args[0])

    def test_reachable_open_or_broken_node_is_not_an_accepted_fixture(self):
        for status in ["200", "403", "404", "503", "timeout", "no HTTP response"]:
            with self.subTest(status=status), patch.object(ep, "NODE", "http://127.0.0.1:7788"), \
                    patch.object(ep, "adb", return_value=self.route), patch.object(ep, "log"), \
                    patch.object(ep, "guest_http_status", side_effect=["401", status]):
                with self.assertRaisesRegex(RuntimeError, "must refuse an absent token with 401"):
                    ep.prepare_node_transport()

    def test_a_connection_the_emulator_cannot_make_yet_is_tried_again(self):
        # The address is read again each time: it can change while the network comes up
        other = self.route.replace("10.0.2.16", "10.0.2.15")
        with patch.object(ep, "NODE", "http://127.0.0.1:7788"), patch.object(ep, "log"), patch.object(ep.time, "sleep"), \
                patch.object(ep, "adb", side_effect=[other, "", self.route]), \
                patch.object(ep, "guest_http_status", side_effect=["exit 1", "exit 1", "401"]) as probe:
            self.assertEqual(ep.prepare_node_transport(), "10.0.2.16:17788")
        self.assertEqual([c.args[0] for c in probe.call_args_list], ["10.0.2.2", "10.0.2.15", "10.0.2.16"])
        # ...an open node is still refused after it, and the wait ends
        with patch.object(ep, "NODE", "http://127.0.0.1:7788"), patch.object(ep, "log"), patch.object(ep.time, "sleep"), \
                patch.object(ep, "adb", return_value=self.route), \
                patch.object(ep, "guest_http_status", side_effect=["401", "exit 1", "200"]):
            with self.assertRaisesRegex(RuntimeError, "got 200"):
                ep.prepare_node_transport()
        with patch.object(ep, "NODE", "http://127.0.0.1:7788"), patch.object(ep, "log"), patch.object(ep.time, "sleep"), \
                patch.object(ep, "adb", return_value=self.route), patch.object(ep, "guest_http_status", return_value="exit 1"), \
                patch.object(ep.time, "monotonic", side_effect=[0, 1, 2, 3, 61, 62, 63]):
            with self.assertRaisesRegex(RuntimeError, "got exit 1"):
                ep.prepare_node_transport()
        # ...and another exit (no `nc` at all) is no network to wait for
        with patch.object(ep, "NODE", "http://127.0.0.1:7788"), patch.object(ep, "log"), patch.object(ep.time, "sleep") as slept, \
                patch.object(ep, "adb", return_value=self.route), patch.object(ep, "guest_http_status", return_value="exit 127"):
            with self.assertRaisesRegex(RuntimeError, "got exit 127"):
                ep.prepare_node_transport()
            slept.assert_not_called()

    def test_reverse_setup_failure_is_fatal(self):
        with patch.object(ep, "NODE", "http://localhost:7788"), patch.object(ep, "log"), \
                patch.object(ep, "guest_http_status", return_value="401"), \
                patch.object(ep, "adb", side_effect=[self.route, RuntimeError("port already bound")]):
            with self.assertRaisesRegex(RuntimeError, "port already bound"):
                ep.prepare_node_transport()
            self.assertFalse(ep.reverse_installed)

    def test_external_fixture_is_refused_before_adb(self):
        for node in ["https://localhost:7788", "http://example.com:7788"]:
            with self.subTest(node=node), patch.object(ep, "NODE", node), patch.object(ep, "adb") as adb:
                with self.assertRaisesRegex(RuntimeError, "runner's loopback"):
                    ep.prepare_node_transport()
                adb.assert_not_called()

    def test_loopback_or_missing_guest_route_is_not_accepted(self):
        for route in ["", "local 10.0.2.2 dev lo src 127.0.0.1", "src 0.0.0.0", "src 8.8.8.8"]:
            with self.subTest(route=route), patch.object(ep, "adb", return_value=route) as adb, \
                    patch.object(ep, "NODE", "http://localhost:7788"):
                with self.assertRaises(RuntimeError):
                    ep.prepare_node_transport()
                self.assertFalse(ep.reverse_installed)
                self.assertEqual(adb.call_count, 1, "no reverse mapping on an invalid route")

    def test_route_waits_for_the_emulator_network(self):
        down = RuntimeError("adb shell ip -4 route get 10.0.2.2: RTNETLINK answers: Network is unreachable")
        with patch.object(ep, "adb", side_effect=[down, down, self.route]) as adb, patch.object(ep, "log"), \
                patch.object(ep.time, "sleep"):
            self.assertEqual(ep.emulator_route(), self.route)
        self.assertEqual(adb.call_count, 3)
        with patch.object(ep, "adb", side_effect=down), patch.object(ep, "log"), patch.object(ep.time, "sleep"), \
                patch.object(ep.time, "monotonic", side_effect=[0, 50, 91]):
            with self.assertRaisesRegex(RuntimeError, "Network is unreachable"):
                ep.emulator_route()
        with patch.object(ep, "adb", side_effect=RuntimeError("adb: device offline")) as adb, patch.object(ep, "log"):
            with self.assertRaisesRegex(RuntimeError, "device offline"):
                ep.emulator_route()
        self.assertEqual(adb.call_count, 1, "only an unreachable network is waited for")

    def test_cleanup_removes_only_this_runs_mapping(self):
        with patch.object(ep, "adb") as adb:
            ep.cleanup_node_transport()
            adb.assert_not_called()
            ep.reverse_installed = True
            ep.cleanup_node_transport()
            adb.assert_called_once_with("reverse", "--remove", "tcp:17788", check=False)
            ep.cleanup_node_transport()
            self.assertEqual(adb.call_count, 1)


class AcceptanceTests(unittest.TestCase):
    def test_first_registration_failure_is_not_hidden_by_later_success(self):
        failed = "WARN player not registered (the node must reach this machine): refused address=10.0.2.16:7790"
        passed = "INFO player registered with the node address=10.0.2.16:7790 outputs=1"
        with patch.object(ep, "logcat", return_value=failed + "\n" + passed):
            self.assertEqual(ep.registered(), (False, "10.0.2.16:7790"))
        with patch.object(ep, "logcat", return_value=passed):
            self.assertEqual(ep.registered(), (True, "10.0.2.16:7790"))
        with patch.object(ep, "logcat", return_value="WARN no player: cannot listen\n" + passed):
            with self.assertRaisesRegex(RuntimeError, "cannot listen"):
                ep.registered()

    def test_enabled_tour_failure_propagates_for_both_enable_values(self):
        def failed(_):
            raise AssertionError("gesture did not open the sheet")

        tour = SimpleNamespace(run=failed)
        loader = SimpleNamespace(exec_module=lambda _: None)
        for mode in ["1", "strict"]:
            with self.subTest(mode=mode), patch.dict(os.environ, {"PM_UI_TOUR": mode}), \
                    patch("importlib.util.spec_from_file_location", return_value=SimpleNamespace(loader=loader)), \
                    patch("importlib.util.module_from_spec", return_value=tour):
                with self.assertRaisesRegex(AssertionError, "gesture did not open the sheet"):
                    ep.run_ui_tour()

    def test_disabled_tour_is_not_loaded(self):
        with patch.dict(os.environ, {"PM_UI_TOUR": ""}), patch("importlib.util.spec_from_file_location") as load:
            ep.run_ui_tour()
            load.assert_not_called()

    def test_adb_failure_and_timeout_never_expose_typed_token(self):
        token = "fixture-sensitive-value"
        with patch.object(ep, "TOKEN", token):
            for outcome in [SimpleNamespace(returncode=1, stdout=token, stderr=""),
                            subprocess.TimeoutExpired(["adb", "shell", "input", "text", token], 120)]:
                args = {"side_effect": outcome} if isinstance(outcome, Exception) else {"return_value": outcome}
                with patch.object(ep.subprocess, "run", **args):
                    with self.assertRaises(RuntimeError) as caught:
                        ep.adb("shell", "input", "text", token)
                    self.assertNotIn(token, str(caught.exception))
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                ep.log(f"failed command with {token}")
            self.assertNotIn(token, output.getvalue())


class ThisPhoneTests(unittest.TestCase):
    """The page's move to "This phone" before the downloaded song plays (to_this_phone)."""
    LINE = "INFO pm_desktop_lib::media_live: media controls: the page controls this zone zone={}\n"

    def run_with(self, start, lands):
        log = [self.LINE.format(start) if start else ""]
        taps = list(lands)

        def tapped(*_):
            zone = taps.pop(0)
            log.append(self.LINE.format(zone) if zone else "")

        def until(what, fn, timeout=60, every=1.0):
            # (no waiting: a page that said nothing has said it by now or never will)
            v = fn()
            if not v:
                raise RuntimeError(f"timed out waiting for {what}")
            return v

        with patch.object(ep, "logcat", side_effect=lambda: "".join(log)), patch.object(ep, "until", until), \
                patch.object(ep, "pick", side_effect=tapped) as pick, \
                patch.object(ep, "diagnose"), patch.object(ep, "log"):
            try:
                ep.to_this_phone("this-phone-test")
            finally:
                self.calls = pick.call_count

    def test_the_apps_own_dialog_on_the_pick_keeps_the_screen(self):
        with patch.object(ep, "logcat", return_value=""), patch.object(ep, "until", side_effect=RuntimeError("no zone said")), \
                patch.object(ep, "pick", side_effect=ep.AppNotResponding("the app itself is not responding")), \
                patch.object(ep, "diagnose") as diagnose, patch.object(ep, "log"):
            with self.assertRaises(ep.AppNotResponding):
                ep.to_this_phone("this-phone-test")
        diagnose.assert_called_once_with("this-phone-test")

    def test_already_on_this_phone_taps_nothing(self):
        self.run_with("browser", [])
        self.assertEqual(self.calls, 0)

    def test_from_another_zone_it_picks_this_phone(self):
        self.run_with("google-sdk-gphone64-x86-64", ["browser"])
        self.assertEqual(self.calls, 1)

    def test_a_tap_on_the_wrong_row_is_tried_again(self):
        self.run_with("google-sdk-gphone64-x86-64", ["null-output-volume", "browser"])
        self.assertEqual(self.calls, 2)

    def test_the_page_left_on_the_wrong_zone_fails(self):
        with self.assertRaisesRegex(RuntimeError, "null-output-volume, not"):
            self.run_with("google-sdk-gphone64-x86-64", ["null-output-volume", "null-output-volume"])
        self.assertEqual(self.calls, 2)

    def test_a_tap_that_changes_nothing_is_tried_again(self):
        self.run_with("google-sdk-gphone64-x86-64", [None, "browser"])
        self.assertEqual(self.calls, 2)

    def test_a_zone_said_before_the_page_started_again_does_not_count(self):
        log = [self.LINE.format("browser"), "I/pubky-music: media controls: the page's message port is set up\n",
               self.LINE.format("null-output-volume")]
        with patch.object(ep, "logcat", side_effect=lambda: "".join(log)):
            self.assertEqual(ep.page_zone(), "null-output-volume")
        log[2] = ""
        with patch.object(ep, "logcat", side_effect=lambda: "".join(log)):
            self.assertIsNone(ep.page_zone())

    def test_pick_taps_only_a_row_that_holds_still(self):
        row = 'text="This phone" bounds="[0,{}][320,{}]"'
        dumps = [[row.format(300, 360)], [row.format(374, 434)], [row.format(374, 434)]]
        with patch.object(ep, "open_picker", return_value=False), \
                patch.object(ep, "ui_nodes", side_effect=lambda **_: dumps.pop(0) if len(dumps) > 1 else dumps[0]), \
                patch.object(ep, "adb") as adb, patch.object(ep, "log"), patch.object(ep.time, "sleep"):
            ep.pick('="This phone', "the page's “This phone”")
        taps = [c.args for c in adb.call_args_list if c.args[:3] == ("shell", "input", "tap")]
        self.assertEqual(taps, [("shell", "input", "tap", "160", "404")])



class NotRespondingTests(unittest.TestCase):
    """ui_nodes() against "isn't responding" dialogs, with adb stubbed: the app's own dialog is a
    failure that no RuntimeError fallback swallows, its screen is kept as evidence, the launcher's
    is answered with Close app and any other app's with Wait."""

    def dialog(self, title):
        return ep._ui(("android", "android:id/alertTitle", title, ""), ("android", "android:id/aerr_close", "Close app", ""),
                      ("android", "android:id/aerr_wait", "Wait", ""))

    def screens(self, *dumps):
        dumps = list(dumps)

        def adb(*args, **_):
            if args[:2] == ("exec-out", "cat"):
                return dumps.pop(0) if len(dumps) > 1 else dumps[0]
            return ""
        return patch.object(ep, "adb", side_effect=adb)

    def test_the_apps_own_dialog_raises_and_is_no_runtime_error(self):
        with self.screens(self.dialog("Odeion isn't responding")), patch.object(ep, "log"), patch.object(ep.time, "sleep"):
            with self.assertRaises(ep.AppNotResponding) as raised:
                ep.ui_nodes()
        self.assertNotIsInstance(raised.exception, RuntimeError)

    def test_with_evidence_the_dialog_is_returned_as_the_screen(self):
        with self.screens(self.dialog("Odeion isn't responding")), patch.object(ep, "log"), patch.object(ep.time, "sleep"):
            nodes = ep.ui_nodes(evidence=True)
        self.assertTrue(any("Odeion isn't responding" in n for n in nodes))

    def test_a_runtime_error_fallback_does_not_hide_it(self):
        # (as type_into, to_this_phone and the probes' "tap another control" fallbacks do)
        def fallback():
            try:
                ep.until("a control", lambda: "Library" in "".join(ep.ui_nodes()), timeout=30)
            except RuntimeError:
                return "went on behind the dialog"
        with self.screens(self.dialog("Odeion isn't responding")), patch.object(ep, "log"), patch.object(ep.time, "sleep"):
            with self.assertRaises(ep.AppNotResponding):
                fallback()

    def answered(self, title):
        """The names of the buttons tapped on `title`'s dialog, the app's Home behind it."""
        dialog = self.dialog(title)
        with self.screens(dialog, ep.SAMPLE_APP_HOME) as adb, patch.object(ep, "log"), patch.object(ep.time, "sleep"):
            nodes = ep.ui_nodes()
        self.assertTrue(any('text="Home"' in n for n in nodes))
        at = {tuple(map(str, ep.center(n))): re.search(r' text="([^"]*)"', n).group(1) for n in re.findall(r"<node [^>]*>", dialog)}
        return [at.get(c.args[3:]) for c in adb.call_args_list if c.args[:3] == ("shell", "input", "tap")]

    def test_the_launchers_dialog_is_answered_with_close_app(self):
        self.assertEqual(self.answered("Pixel Launcher isn't responding"), ["Close app"])

    def test_another_apps_dialog_is_answered_with_wait(self):
        self.assertEqual(self.answered("System UI isn't responding"), ["Wait"])

    def update_question(self):
        return ep._ui((ep.PKG, "android:id/alertTitle", "Update Odeion", ""),
                      (ep.PKG, "android:id/message", "Odeion 0.2.4-637 is available (this is 0.2.4-636).", ""),
                      (ep.PKG, "android:id/button2", "LATER", ""), (ep.PKG, "android:id/button1", "INSTALL", ""))

    def test_the_apps_update_question_is_answered_with_later(self):
        # A release run built before a newer edge published: the question covers the connect page
        connect = ep._ui((ep.PKG, "", "Connect to a node by address", ""))
        with self.screens(self.update_question(), connect) as adb, patch.object(ep, "log"), patch.object(ep.time, "sleep"):
            nodes = ep.ui_nodes()
        self.assertTrue(any("Connect to a node by address" in n for n in nodes))
        taps = [c.args for c in adb.call_args_list if c.args[:3] == ("shell", "input", "tap")]
        later = next(n for n in re.findall(r"<node [^>]*>", self.update_question()) if "LATER" in n)
        self.assertEqual(taps, [("shell", "input", "tap", *map(str, ep.center(later)))])

    def test_the_same_words_on_a_page_are_not_tapped(self):
        page = ep._ui((ep.PKG, "", "Update Odeion", ""), (ep.PKG, "", "Later", ""))
        with self.screens(page) as adb, patch.object(ep, "log"), patch.object(ep.time, "sleep"):
            ep.ui_nodes()
        self.assertFalse([c for c in adb.call_args_list if c.args[:3] == ("shell", "input", "tap")])


class DumpCrashTests(unittest.TestCase):
    """`uiautomator dump` can crash by itself (nightly run 52662450447: "Bad file descriptor" in
    UiAutomation after the dump was written, exit code not 0)."""

    def read(self, crashes, said="UI hierchary dumped to: /sdcard/ui.xml"):
        dumps = []

        def fake_adb(*args, check=True):
            if args[:3] == ("shell", "uiautomator", "dump"):
                dumps.append(args)
                if len(dumps) <= crashes:
                    raise RuntimeError(f"adb shell uiautomator dump /sdcard/ui.xml: {said}")
            return '<node text="Library" bounds="[0,0][10,10]" />' if args[:2] == ("exec-out", "cat") else ""

        with patch.object(ep, "adb", side_effect=fake_adb), patch.object(ep, "log"), patch.object(ep.time, "sleep"):
            try:
                return len(dumps), ep.ui_nodes(), len(dumps)
            except RuntimeError as e:
                return None, e, len(dumps)

    def test_one_crash_is_read_again(self):
        _, nodes, dumps = self.read(1)
        self.assertEqual(dumps, 2)
        self.assertIn("Library", "".join(nodes))

    def test_a_second_crash_is_an_error(self):
        _, error, dumps = self.read(2)
        self.assertEqual(dumps, 2)
        self.assertIsInstance(error, RuntimeError)

    def test_any_other_failure_is_not_read_again(self):
        _, error, dumps = self.read(1, said="device offline")
        self.assertEqual(dumps, 1)
        self.assertIn("device offline", str(error))


class VolumeKeyTests(unittest.TestCase):
    """press_volume_up(): one press, and only with the app's window in front."""
    APP = f"mCurrentFocus=Window{{8e2b11 u0 {ep.PKG}/{ep.PKG}.MainActivity}}"
    DIALOG = "mCurrentFocus=Window{d103337 u0 Application Not Responding: com.google.android.apps.nexuslauncher}"

    def press(self, *windows, ui_nodes=None):
        windows = list(windows)
        self.did = []

        def adb(*args, **_):
            if args[:3] == ("shell", "dumpsys", "window"):
                now = windows.pop(0) if len(windows) > 1 else windows[0]
                # The whole dump of Android 11 to 14 still holds the launcher's dialog from before
                return now if args[3:] == ("displays",) else f"WINDOW MANAGER LAST ANR\n  {self.DIALOG}\n{now}"
            self.did.append(args[-1])
            return ""
        with patch.object(ep, "adb", side_effect=adb), patch.object(ep.time, "sleep"), \
                patch.object(ep, "ui_nodes", side_effect=ui_nodes or (lambda: self.did.append("dialog answered"))):
            ep.press_volume_up()

    def test_with_the_app_in_front_it_is_pressed_once(self):
        self.press(self.APP)
        self.assertEqual(self.did, ["KEYCODE_VOLUME_UP"])

    def test_a_dialog_over_the_app_is_answered_before_the_press(self):
        self.press(self.DIALOG, self.APP)
        self.assertEqual(self.did, ["dialog answered", "KEYCODE_VOLUME_UP"])

    def test_the_apps_own_dialog_fails_without_a_press(self):
        with self.assertRaises(ep.AppNotResponding):
            self.press(self.DIALOG, ui_nodes=ep.AppNotResponding("the app itself is not responding"))
        self.assertEqual(self.did, [])

    def test_the_app_never_in_front_fails_without_a_press(self):
        with patch.object(ep.time, "time", side_effect=range(0, 1000, 20)):
            with self.assertRaisesRegex(RuntimeError, "Application Not Responding"):
                self.press(self.DIALOG)
        self.assertNotIn("KEYCODE_VOLUME_UP", self.did)


class TypeIntoTests(unittest.TestCase):
    """type_into(): waits for steady position, focus before typing, and readable text verification."""

    def test_unreadable_field_retries_tap_without_typing_into_wrong_field(self):
        focused = [False, True]
        tapped = []
        typed = []

        def fake_tap(pred, what):
            tapped.append((what, focused[min(len(tapped), len(focused) - 1)]))

        def fake_find(pred):
            idx = max(0, len(tapped) - 1)
            return '<node resource-id="tok" focused="true" />' if focused[idx] else '<node resource-id="tok" focused="false" />'

        def fake_until(what, fn, timeout=60, every=1.0):
            v = fn()
            if not v:
                raise RuntimeError(f"timed out waiting for {what}")
            return v

        def fake_adb(*args, **_):
            if args[:2] == ("shell", "input"):
                typed.append((len(tapped), args))
            return ""

        with patch.object(ep, "tap", side_effect=fake_tap), patch.object(ep, "find", side_effect=fake_find), \
                patch.object(ep, "until", side_effect=fake_until), patch.object(ep, "adb", side_effect=fake_adb), \
                patch.object(ep, "log"):
            ep.type_into(lambda n: 'resource-id="tok"' in n, "the token field", "secret-tok", readable=False)

        self.assertEqual(len(tapped), 2, "must tap again when the first tap missed focus")
        self.assertTrue(typed, f"must type after focusing the token field: {typed}")
        self.assertIn((2, ("shell", "input", "text", "secret-tok")), typed)
        self.assertTrue(all(attempt == 2 for attempt, _ in typed), f"must not type while unfocused: {typed}")

    def test_unreadable_field_never_focused_fails_without_typing(self):
        typed = []

        def fake_until(what, fn, timeout=60, every=1.0):
            if fn():
                return True
            raise RuntimeError(f"timed out waiting for {what}")

        with patch.object(ep, "tap"), \
                patch.object(ep, "ui_nodes", return_value=[
                    '<node resource-id="url" class="android.widget.EditText" focused="true" />',
                    '<node resource-id="tok" class="android.widget.EditText" password="true" focused="false" />',
                ]), \
                patch.object(ep, "until", side_effect=fake_until), \
                patch.object(ep, "adb", side_effect=lambda *a, **_: typed.append(a) or ""), patch.object(ep, "log"):
            with self.assertRaisesRegex(RuntimeError, "focus"):
                ep.type_into(lambda n: 'resource-id="tok"' in n, "the token field", "secret-tok", readable=False)
        self.assertEqual(typed, [], "must never type into an unfocused unreadable field while another EditText is focused")

    def test_unreadable_field_omitting_focus_falls_back_after_final_tap(self):
        typed = []
        taps = []
        before = [
            '<node resource-id="url" class="android.widget.EditText" text="http://10.0.2.16:17788" bounds="[42,700][1042,820]" />',
            '<node resource-id="tok" class="android.widget.EditText" password="true" text="" bounds="[42,1151][1042,1270]" />',
        ]
        after = [
            '<node resource-id="url" class="android.widget.EditText" text="http://10.0.2.16:17788" bounds="[42,700][1042,820]" />',
            '<node resource-id="tok" class="android.widget.EditText" password="true" text="•••••" bounds="[42,1151][1042,1270]" />',
        ]

        def fake_until(what, fn, timeout=60, every=1.0):
            if fn():
                return True
            raise RuntimeError(f"timed out waiting for {what}")

        def fake_adb(*args, **_):
            typed.append(args)
            return ""

        def fake_nodes(**_):
            return after if ("shell", "input", "text", "pmchk") in typed else before

        with patch.object(ep, "tap", side_effect=lambda _p, what: taps.append(what)), \
                patch.object(ep, "ui_nodes", side_effect=fake_nodes), \
                patch.object(ep, "until", side_effect=fake_until), \
                patch.object(ep, "adb", side_effect=fake_adb), patch.object(ep, "log"):
            ep.type_into(lambda n: 'resource-id="tok"' in n, "the token field", "secret-tok", readable=False)
        self.assertEqual(len(taps), 3)
        texts = [a[3] for a in typed if a[:3] == ("shell", "input", "text")]
        self.assertEqual(texts, ["pmchk", "secret-tok"])

    def test_unreadable_field_omitting_focus_refuses_when_canary_hits_other_field(self):
        typed = []
        before = [
            '<node resource-id="url" class="android.widget.EditText" text="http://10.0.2.16:17788" bounds="[42,700][1042,820]" />',
            '<node resource-id="tok" class="android.widget.EditText" password="true" text="" bounds="[42,1151][1042,1270]" />',
        ]
        after = [
            '<node resource-id="url" class="android.widget.EditText" text="http://10.0.2.16:17788pmchk" bounds="[42,700][1042,820]" />',
            '<node resource-id="tok" class="android.widget.EditText" password="true" text="" bounds="[42,1151][1042,1270]" />',
        ]

        def fake_until(what, fn, timeout=60, every=1.0):
            if fn():
                return True
            raise RuntimeError(f"timed out waiting for {what}")

        def fake_nodes(**_):
            return after if ("shell", "input", "text", "pmchk") in typed else before

        with patch.object(ep, "tap"), \
                patch.object(ep, "ui_nodes", side_effect=fake_nodes), \
                patch.object(ep, "until", side_effect=fake_until), \
                patch.object(ep, "adb", side_effect=lambda *a, **_: typed.append(a) or ""), patch.object(ep, "log"):
            with self.assertRaisesRegex(RuntimeError, "focus"):
                ep.type_into(lambda n: 'resource-id="tok"' in n, "the token field", "secret-tok", readable=False)
        texts = [a[3] for a in typed if a[:3] == ("shell", "input", "text")]
        self.assertEqual(texts, ["pmchk"], "must never send secret when canary reaches another editable field")
        self.assertIn(("shell", "input", "keyevent", *["KEYCODE_DEL"] * 5), typed)

    def test_unreadable_field_omitting_focus_refuses_when_canary_changes_nothing(self):
        typed = []

        def fake_until(what, fn, timeout=60, every=1.0):
            if fn():
                return True
            raise RuntimeError(f"timed out waiting for {what}")

        with patch.object(ep, "tap"), \
                patch.object(ep, "ui_nodes", return_value=[
                    '<node resource-id="url" class="android.widget.EditText" text="http://10.0.2.16:17788" bounds="[42,700][1042,820]" />',
                    '<node resource-id="tok" class="android.widget.EditText" password="true" text="" bounds="[42,1151][1042,1270]" />',
                ]), \
                patch.object(ep, "until", side_effect=fake_until), \
                patch.object(ep, "adb", side_effect=lambda *a, **_: typed.append(a) or ""), patch.object(ep, "log"):
            with self.assertRaisesRegex(RuntimeError, "focus"):
                ep.type_into(lambda n: 'resource-id="tok"' in n, "the token field", "secret-tok", readable=False)
        texts = [a[3] for a in typed if a[:3] == ("shell", "input", "text")]
        self.assertEqual(texts, ["pmchk"], "must never send secret when canary changes no field")

    def test_unreadable_field_omitting_focus_refuses_while_other_edittext_focused(self):
        typed = []

        def fake_until(what, fn, timeout=60, every=1.0):
            if fn():
                return True
            raise RuntimeError(f"timed out waiting for {what}")

        with patch.object(ep, "tap"), \
                patch.object(ep, "ui_nodes", return_value=[
                    '<node resource-id="url" class="android.widget.EditText" focused="true" />',
                    '<node resource-id="tok" class="android.widget.EditText" password="true" bounds="[42,1151][1042,1270]" />',
                ]), \
                patch.object(ep, "until", side_effect=fake_until), \
                patch.object(ep, "adb", side_effect=lambda *a, **_: typed.append(a) or ""), patch.object(ep, "log"):
            with self.assertRaisesRegex(RuntimeError, "focus"):
                ep.type_into(lambda n: 'resource-id="tok"' in n, "the token field", "secret-tok", readable=False)
        self.assertEqual(typed, [], "must refuse fallback when another EditText explicitly owns focus")

    def test_unreadable_missing_target_does_not_fall_back(self):
        typed = []

        def fake_until(what, fn, timeout=60, every=1.0):
            if fn():
                return True
            raise RuntimeError(f"timed out waiting for {what}")

        with patch.object(ep, "tap"), \
                patch.object(ep, "ui_nodes", return_value=['<node class="android.view.View" />']), \
                patch.object(ep, "until", side_effect=fake_until), \
                patch.object(ep, "adb", side_effect=lambda *a, **_: typed.append(a) or ""), patch.object(ep, "log"):
            with self.assertRaisesRegex(RuntimeError, "focus"):
                ep.type_into(lambda n: 'resource-id="tok"' in n, "the token field", "secret-tok", readable=False)
        self.assertEqual(typed, [], "must refuse fallback when the target node is missing")

    def test_tap_scrolls_when_clipped_behind_keyboard(self):
        dumps = [
            [
                '<node class="android.webkit.WebView" bounds="[0,136][1080,1520]" />',
                '<node resource-id="tok" password="true" bounds="[42,1621][1042,1520]" />',
            ],
            [
                '<node class="android.webkit.WebView" bounds="[0,136][1080,1520]" />',
                '<node resource-id="tok" password="true" bounds="[42,1621][1042,1520]" />',
            ],
            [
                '<node class="android.webkit.WebView" bounds="[0,136][1080,1520]" />',
                '<node resource-id="tok" password="true" bounds="[42,1151][1042,1270]" />',
            ],
            [
                '<node class="android.webkit.WebView" bounds="[0,136][1080,1520]" />',
                '<node resource-id="tok" password="true" bounds="[42,1151][1042,1270]" />',
            ],
        ]
        cmds = []

        def fake_adb(*args, **_):
            cmds.append(args)
            return ""

        with patch.object(ep, "ui_nodes", side_effect=dumps), \
                patch.object(ep, "adb", side_effect=fake_adb), \
                patch.object(ep.time, "sleep"), patch.object(ep, "log"):
            ep.tap(lambda n: 'resource-id="tok"' in n, "the token field")

        swipes = [a for a in cmds if a[:3] == ("shell", "input", "swipe")]
        taps = [a for a in cmds if a[:3] == ("shell", "input", "tap")]
        self.assertEqual(swipes, [("shell", "input", "swipe", "540", "1174", "540", "482", "300")])
        self.assertEqual(taps, [("shell", "input", "tap", "542", "1210")])

    def test_tap_scrolls_when_partially_covered_below_webview(self):
        dumps = [
            [
                '<node class="android.webkit.WebView" bounds="[0,136][1080,1520]" />',
                '<node resource-id="manual-go" text="Connect" bounds="[42,1500][1042,1600]" />',
            ],
            [
                '<node class="android.webkit.WebView" bounds="[0,136][1080,1520]" />',
                '<node resource-id="manual-go" text="Connect" bounds="[42,1500][1042,1600]" />',
            ],
            [
                '<node class="android.webkit.WebView" bounds="[0,136][1080,1520]" />',
                '<node resource-id="manual-go" text="Connect" bounds="[42,1151][1042,1270]" />',
            ],
            [
                '<node class="android.webkit.WebView" bounds="[0,136][1080,1520]" />',
                '<node resource-id="manual-go" text="Connect" bounds="[42,1151][1042,1270]" />',
            ],
        ]
        cmds = []

        def fake_adb(*args, **_):
            cmds.append(args)
            return ""

        with patch.object(ep, "ui_nodes", side_effect=dumps), \
                patch.object(ep, "adb", side_effect=fake_adb), \
                patch.object(ep.time, "sleep"), patch.object(ep, "log"):
            ep.tap(lambda n: 'resource-id="manual-go"' in n, "the Connect button")

        swipes = [a for a in cmds if a[:3] == ("shell", "input", "swipe")]
        taps = [a for a in cmds if a[:3] == ("shell", "input", "tap")]
        self.assertEqual(swipes, [("shell", "input", "swipe", "540", "1174", "540", "482", "300")])
        self.assertEqual(taps, [("shell", "input", "tap", "542", "1210")])

    def test_readable_field_retries_until_text_matches(self):
        reads = [
            '<node resource-id="url" focused="true" text="" />',
            '<node resource-id="url" focused="true" text="10.0" />',
            '<node resource-id="url" focused="true" text="10.0" />',
            '<node resource-id="url" focused="true" text="10.0.2.16:17788" />',
            '<node resource-id="url" focused="true" text="10.0.2.16:17788" />',
        ]
        with patch.object(ep, "tap"), patch.object(ep, "find", side_effect=reads), \
                patch.object(ep, "until", side_effect=lambda what, fn, **_: fn() or (_ for _ in ()).throw(RuntimeError(what))), \
                patch.object(ep, "adb", return_value="") as adb, patch.object(ep, "log"):
            ep.type_into(lambda n: 'resource-id="url"' in n, "the address field", "10.0.2.16:17788")
        texts = [c.args[3] for c in adb.call_args_list if c.args[:3] == ("shell", "input", "text")]
        self.assertEqual(texts, ["10.0.2.16:17788", "10.0.2.16:17788"])


class BackgroundConnectTests(unittest.TestCase):
    """connect_app() and part_c() in android-background-probe.py."""

    def test_connect_waits_for_network_and_uses_type_into_for_both_fields(self):
        events = []
        typed = []
        tmp = Path(tempfile.mkdtemp(prefix="bg-connect-test-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(tmp, ignore_errors=True))

        def fake_adb(*args, **_):
            if args[:3] == ("shell", "getprop", "ro.build.version.sdk"):
                return "35\n"
            if args[:4] == ("shell", "am", "start", "-W"):
                events.append("am_start")
            if args[:3] == ("shell", "input", "keyevent"):
                events.append(("keyevent", args[3]))
            return ""

        def fake_prepare():
            events.append("prepare_node_transport")
            return "10.0.2.16:17788"

        def fake_relay(addr):
            events.append(("relay", addr))

        def fake_type_into(pred, what, text, readable=True):
            typed.append((what, text, readable))
            events.append(("type_into", what))
            if what == "the address field":
                assert pred('<node resource-id="url" class="android.widget.EditText" />')
                assert not pred('<node text="Other" />')
            else:
                assert pred('<node resource-id="tok" class="android.widget.EditText" password="true" />')

        def fake_until(what, fn, timeout=60, every=1.0):
            return fn() or (_ for _ in ()).throw(RuntimeError(what))

        def fake_tap(pred, what):
            if "Connect button" in what:
                assert pred('<node text="Connect" class="android.widget.Button" />')
            events.append(("tap", what))

        with patch.object(bg, "out", tmp), patch.object(bg.ep, "out", tmp), \
                patch.object(bg, "sdk", 0), patch.object(bg, "lc_proc", None), patch.object(bg, "app_node", ""), \
                patch.object(bg, "adb", side_effect=fake_adb), patch.object(bg.ep, "adb", side_effect=fake_adb), \
                patch.object(bg, "tap", side_effect=fake_tap), \
                patch.object(bg, "until", side_effect=fake_until), \
                patch.object(bg, "ui_nodes", return_value=['<node text="Now playing" />']), \
                patch.object(bg, "shot"), patch.object(bg, "log"), \
                patch.object(bg.ep, "prepare_node_transport", side_effect=fake_prepare), \
                patch.object(bg.ep, "relay", side_effect=fake_relay), \
                patch.object(bg.ep, "type_into", side_effect=fake_type_into), \
                patch.object(bg.ep, "logcat", return_value="player service started\nplayer registered with the node address=10.0.2.16:7790 outputs=1\n"), \
                patch.object(bg.subprocess, "Popen", return_value=SimpleNamespace(terminate=lambda: None)):
            _, addr = bg.connect_app()

        self.assertEqual(addr, "10.0.2.16:7790")
        self.assertEqual(events, [
            "prepare_node_transport",
            ("relay", "10.0.2.16:7790"),
            "am_start",
            ("tap", "“Connect to a node by address”"),
            ("type_into", "the address field"),
            ("type_into", "the token field"),
            ("tap", "the Connect button"),
        ])
        self.assertEqual(typed, [("the address field", "10.0.2.16:17788", True),
                                 ("the token field", bg.ep.TOKEN, False)])

    def test_cant_reach_with_network_up_fails_without_retry_and_redacts_token(self):
        tmp = Path(tempfile.mkdtemp(prefix="bg-cant-reach-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(tmp, ignore_errors=True))
        submits = []

        def fake_tap(pred, what):
            if "Connect button" in what:
                submits.append(what)

        err_nodes = [
            f'<node resource-id="tok" text="{bg.ep.TOKEN}" />',
            f'<node text="Can&apos;t reach http://10.0.2.16:17788{bg.ep.TOKEN}" />',
        ]

        with patch.object(bg, "out", tmp), patch.object(bg.ep, "out", tmp), \
                patch.object(bg, "sdk", 0), patch.object(bg, "lc_proc", None), patch.object(bg, "app_node", ""), \
                patch.object(bg, "adb", side_effect=lambda *a, **_: "35\n" if a[:3] == ("shell", "getprop", "ro.build.version.sdk") else ""), \
                patch.object(bg.ep, "adb", side_effect=lambda *a, **_: "35\n" if a[:3] == ("shell", "getprop", "ro.build.version.sdk") else ""), \
                patch.object(bg, "tap", side_effect=fake_tap), \
                patch.object(bg, "until", side_effect=lambda what, fn, **_: fn() or (_ for _ in ()).throw(RuntimeError(what))), \
                patch.object(bg, "ui_nodes", return_value=err_nodes), \
                patch.object(bg, "log"), \
                patch.object(bg.ep, "prepare_node_transport", return_value="10.0.2.16:17788"), \
                patch.object(bg.ep, "relay"), \
                patch.object(bg.ep, "type_into"), \
                patch.object(bg.subprocess, "Popen", return_value=SimpleNamespace(terminate=lambda: None)), \
                patch.object(bg.subprocess, "run"):
            with self.assertRaisesRegex(RuntimeError, "Can't reach") as caught:
                bg.connect_app()

        self.assertEqual(len(submits), 1, "must not retry Connect when Can't reach appears with network up")
        self.assertNotIn(bg.ep.TOKEN, str(caught.exception))
        dumped = (tmp / "connect-timeout-ui.txt").read_text()
        self.assertIn("reach", dumped)
        self.assertNotIn(bg.ep.TOKEN, dumped)

    def test_network_wait_failure_aborts_before_starting_app(self):
        tmp = Path(tempfile.mkdtemp(prefix="bg-net-down-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(tmp, ignore_errors=True))
        with patch.object(bg, "out", tmp), patch.object(bg.ep, "out", tmp), \
                patch.object(bg, "sdk", 0), patch.object(bg, "lc_proc", None), patch.object(bg, "app_node", ""), \
                patch.object(bg, "adb", return_value="35\n") as adb, \
                patch.object(bg.ep, "relay"), \
                patch.object(bg, "log"), \
                patch.object(bg.subprocess, "Popen", side_effect=AssertionError("must not start logcat before network")), \
                patch.object(bg.ep, "prepare_node_transport", side_effect=RuntimeError("Network is unreachable")):
            with self.assertRaisesRegex(RuntimeError, "Network is unreachable"):
                bg.connect_app()
        started = [c for c in adb.call_args_list if c.args[:3] == ("shell", "am", "start")]
        self.assertEqual(started, [])

    def test_part_c_restores_adb_reverse_after_adb_root(self):
        tmp = Path(tempfile.mkdtemp(prefix="bg-partc-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(tmp, ignore_errors=True))
        seen = []
        statuses = ["exit 1", "401"]

        def fake_run(cmd, **_):
            seen.append(tuple(cmd))
            return SimpleNamespace(stdout="restarting adbd as root\n", stderr="", returncode=0)

        def fake_ep_adb(*args, **_):
            seen.append(("ep_adb", *args))
            return ""

        def fake_bg_adb(*args, **_):
            seen.append(("bg_adb", *args))
            return ""

        with patch.object(bg, "out", tmp), patch.object(bg.ep, "out", tmp), \
                patch.object(bg, "app_node", "10.0.2.16:17788"), \
                patch.object(bg.ep, "NODE", "http://127.0.0.1:7788"), \
                patch.object(bg.subprocess, "run", side_effect=fake_run), \
                patch.object(bg, "adb", side_effect=fake_bg_adb), patch.object(bg.ep, "adb", side_effect=fake_ep_adb), \
                patch.object(bg.ep, "guest_http_status", side_effect=lambda h, p: (seen.append(("status", h, p)), statuses.pop(0))[1]), \
                patch.object(bg, "restart_logcat", side_effect=lambda: seen.append("restart_logcat")), \
                patch.object(bg, "tap_text"), patch.object(bg, "ui_nodes", return_value=[]), \
                patch.object(bg, "mini_time", return_value="0:01"), patch.object(bg, "players", return_value=[]), \
                patch.object(bg, "away", return_value=(10, 60, 10, 60)), \
                patch.object(bg, "shot"), patch.object(bg, "log"), patch.object(bg.time, "sleep"), \
                patch.object(bg.time, "monotonic", side_effect=[0, 10, 10]):
            bg.part_c()

        want = [
            ("adb", "root"),
            ("adb", "wait-for-device"),
            "restart_logcat",
            ("status", "10.0.2.16", 17788),
            ("ep_adb", "reverse", "tcp:17788", "tcp:7788"),
            ("status", "10.0.2.16", 17788),
            ("bg_adb", "shell", "am", "start", "-W", "-n", f"{bg.PKG}/.MainActivity"),
        ]
        pos = -1
        for step in want:
            pos = seen.index(step, pos + 1)

    def test_part_c_retries_transient_probes_before_and_after_reverse(self):
        statuses = ["exit 1", "timeout", "exit 1", "exit 1", "timeout", "401"]
        calls = []

        def fake_status(h, p):
            s = statuses.pop(0)
            calls.append(("status", s))
            return s

        with patch.object(bg, "app_node", "10.0.2.16:17788"), \
                patch.object(bg.ep, "NODE", "http://127.0.0.1:7788"), \
                patch.object(bg.ep, "adb", side_effect=lambda *a, **_: calls.append(("adb", *a)) or ""), \
                patch.object(bg.ep, "guest_http_status", side_effect=fake_status), \
                patch.object(bg, "log"), patch.object(bg.time, "sleep"), \
                patch.object(bg.time, "monotonic", side_effect=[0, 1, 2, 10, 10, 11, 12, 13]):
            bg.ensure_node_transport()

        self.assertEqual(calls, [
            ("status", "exit 1"),
            ("status", "timeout"),
            ("status", "exit 1"),
            ("adb", "reverse", "tcp:17788", "tcp:7788"),
            ("status", "exit 1"),
            ("status", "timeout"),
            ("status", "401"),
        ])

        with patch.object(bg, "app_node", "10.0.2.16:17788"), \
                patch.object(bg.ep, "NODE", "http://127.0.0.1:7788"), \
                patch.object(bg.ep, "adb", side_effect=AssertionError("must not rebind on wrong fixture 200")), \
                patch.object(bg.ep, "guest_http_status", return_value="200"), \
                patch.object(bg, "log"), patch.object(bg.time, "sleep"), \
                patch.object(bg.time, "monotonic", side_effect=[0]):
            with self.assertRaisesRegex(RuntimeError, "got 200"):
                bg.ensure_node_transport()

    def test_main_cleans_up_node_transport_on_failure(self):
        tmp = Path(tempfile.mkdtemp(prefix="bg-cleanup-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(tmp, ignore_errors=True))
        with patch.object(bg, "out", tmp), patch.object(bg.ep, "out", tmp), \
                patch.object(bg, "node_toml"), \
                patch.object(bg, "until", side_effect=[True, [{"id": 1}]]), \
                patch.object(bg, "connect_app", side_effect=RuntimeError("connect failed")), \
                patch.object(bg, "shot"), patch.object(bg, "ui_nodes", return_value=[]), \
                patch.object(bg, "dump"), patch.object(bg, "log"), \
                patch.object(bg.ep, "cleanup_node_transport") as cleanup, \
                patch.object(bg.subprocess, "Popen", return_value=SimpleNamespace(terminate=lambda: None)), \
                patch.object(bg.subprocess, "run"):
            with self.assertRaisesRegex(RuntimeError, "connect failed"):
                bg.main()
        cleanup.assert_called_once_with()


class FailureDiagnosticsTests(unittest.TestCase):
    """Failure logging for zone state, page state, event connection, and stopped-zone detection after NEXT."""

    def fake_urlopen(self, handler):
        def _open(req, timeout=30):
            body = json.loads(req.data.decode()) if req.data else None
            path = req.full_url.removeprefix(ep.NODE)
            payload = handler(req.get_method(), path, body, timeout)

            class Resp:
                def __enter__(self_r): return self_r
                def __exit__(self_r, *_): pass
                def read(self_r): return json.dumps(payload).encode()

            return Resp()

        return patch.object(ep.urllib.request, "urlopen", side_effect=_open)

    def test_tap_mini_player_failure_logs_zone_page_event_state_and_redacts_token(self):
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp)
            (out_dir / "node.log").write_text(
                "2026-12-28T22:00:00Z DEBUG pm_api::events: event stream opened seq=4\n"
                f"2026-12-28T22:01:00Z DEBUG pm_api::events: event stream closed token={ep.TOKEN}\n"
            )
            zones = [{
                "id": "phone-z",
                "name": "Phone",
                "transport": "playing",
                "queue_index": 1,
                "error": f"bad token {ep.TOKEN}",
                "now_playing": {"position_ms": 1234, "item": {"title": "Tone"}},
            }]

            def fake_node(method, path, body=None, timeout=30):
                self.assertEqual(timeout, 5)
                if path == "/v1/zones":
                    return zones
                if path == "/v1/zones/phone-z":
                    return zones[0]
                return {}

            fake_lc = (
                "I/pubky-music: media controls: the page's message port is set up\n"
                f"I/pubky-music: media controls: the page controls this zone zone=browser token={ep.TOKEN}\n"
            )
            screen = [
                f'<node text="Home {ep.TOKEN}" bounds="[0,0][320,100]" />',
                '<node text="Main" bounds="[0,580][320,640]" />',
            ]
            with patch.object(ep, "out", out_dir), \
                    patch.object(ep, "active_zid", "phone-z"), \
                    patch.object(ep, "mini_player_at", []), \
                    patch.object(ep, "ui_nodes", return_value=screen), \
                    patch.object(ep, "adb", return_value=f"package={ep.PKG}\nactive=true token={ep.TOKEN}\n"), \
                    patch.object(ep, "focus_now", return_value=(True, f"the app has the focus ({ep.PKG})")), \
                    patch.object(ep, "logcat", return_value=fake_lc), \
                    self.fake_urlopen(fake_node), \
                    patch.object(ep, "until", side_effect=RuntimeError("timed out waiting for the mini player")), \
                    patch.object(ep, "log"):
                with self.assertRaises(RuntimeError) as ctx:
                    ep.tap_mini_player()

            msg = str(ctx.exception)
            self.assertNotIn(ep.TOKEN, msg)
            self.assertIn("page_zone=browser", msg)
            self.assertIn("phone-z:playing", msg)
            self.assertIn("event stream closed token=[redacted]", msg)
            for name in ("ui-mini-player.txt", "media-mini-player.txt", "zones-mini-player.json", "events-mini-player.txt", "media_session.txt"):
                txt = (out_dir / name).read_text()
                self.assertNotIn(ep.TOKEN, txt, f"token leaked in {name}")
            self.assertIn("page_zone=browser", (out_dir / "media-mini-player.txt").read_text())

    def test_diagnose_never_masks_failure_when_node_and_adb_fail(self):
        import tempfile, urllib.error

        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp)
            fake_lc = "I/pubky-music: media controls: the page's message port is set up\nmedia controls: the page controls this zone zone=browser\n"
            with patch.object(ep, "out", out_dir), \
                    patch.object(ep, "active_zid", "phone-z"), \
                    patch.object(ep, "mini_player_at", []), \
                    patch.object(ep, "ui_nodes", side_effect=RuntimeError("adb offline")), \
                    patch.object(ep, "focus_now", side_effect=RuntimeError("adb no displays")), \
                    patch.object(ep, "our_session", side_effect=RuntimeError("adb no session")), \
                    patch.object(ep, "logcat", return_value=fake_lc), \
                    patch.object(ep.urllib.request, "urlopen", side_effect=urllib.error.URLError("connection refused")), \
                    patch.object(ep, "open_picker", return_value=False), \
                    patch.object(ep, "until", side_effect=RuntimeError("timed out waiting for the mini player")), \
                    patch.object(ep, "adb"), \
                    patch.object(ep, "log"), patch.object(ep.time, "sleep"):
                with self.assertRaisesRegex(RuntimeError, "timed out waiting for the mini player"):
                    ep.tap_mini_player()
                # Partial logcat diagnostics must survive focus_now/our_session adb failures
                media_txt = (out_dir / "media-mini-player.txt").read_text()
                self.assertIn("page_zone=browser", media_txt)
                self.assertIn("connection refused", (out_dir / "zones-mini-player.json").read_text())

                with patch.object(ep, "time") as t_mod:
                    t_mod.time.side_effect = [0, 100, 100, 200, 200, 300, 300, 400]
                    with self.assertRaisesRegex(RuntimeError, "timed out waiting for Null output"):
                        ep.pick("Null output", "Null output")
                self.assertTrue((out_dir / "zones-picker.json").is_file())

    def test_media_controls_fails_when_zone_stopped_after_next_using_real_api(self):
        import tempfile

        z_states = {
            "before": {"id": "phone-z", "name": "Phone", "output": "net:10.0.2.15:7790/audio", "transport": "playing", "queue_index": 0, "volume": {"percent": 0}, "now_playing": {"item": {"title": "Tone"}, "position_ms": 5000}},
            "paused": {"id": "phone-z", "name": "Phone", "output": "net:10.0.2.15:7790/audio", "transport": "paused", "queue_index": 0, "volume": {"percent": 7}, "now_playing": {"item": {"title": "Tone"}, "position_ms": 5000}},
            "zero": {"id": "phone-z", "name": "Phone", "output": "net:10.0.2.15:7790/audio", "transport": "paused", "queue_index": 0, "volume": {"percent": 0}, "now_playing": {"item": {"title": "Tone"}, "position_ms": 5000}},
            "vol1": {"id": "phone-z", "name": "Phone", "output": "net:10.0.2.15:7790/audio", "transport": "paused", "queue_index": 0, "volume": {"percent": 7}, "now_playing": {"item": {"title": "Tone"}, "position_ms": 5000}},
            "resumed": {"id": "phone-z", "name": "Phone", "output": "net:10.0.2.15:7790/audio", "transport": "playing", "queue_index": 0, "volume": {"percent": 0}, "now_playing": {"item": {"title": "Tone"}, "position_ms": 5000}},
            "after_next_stopped": {"id": "phone-z", "name": "Phone", "output": "net:10.0.2.15:7790/audio", "transport": "stopped", "queue_index": 1, "error": "stream ended", "volume": {"percent": 0}, "now_playing": None},
        }
        cur = ["before"]
        stream = [0, 15]

        def fake_node(method, path, body=None, timeout=30):
            if method == "POST" and path.endswith("/transport"):
                if body.get("action") == "pause":
                    cur[0] = "paused"
                elif body.get("action") == "play":
                    cur[0] = "resumed"
                return {}
            if method == "POST" and path.endswith("/volume"):
                stream[0] = 0
                cur[0] = "zero"
                return {}
            if path == "/v1/zones":
                return [z_states[cur[0]]]
            return z_states[cur[0]]

        def fake_adb(*args, **_):
            if args == ("shell", "input", "keyevent", "KEYCODE_VOLUME_UP"):
                stream[0] = 1
                cur[0] = "vol1"
            elif args == ("shell", "input", "keyevent", "KEYCODE_MEDIA_NEXT"):
                cur[0] = "after_next_stopped"
            elif args[:3] == ("shell", "dumpsys", "media_session"):
                return f"package={ep.PKG}\nactive=true\nstate=PlaybackState {{state=PLAYING(3)}}\nTone\n"
            return ""

        def fake_until(what, fn, timeout=60, every=1.0):
            v = fn()
            if v:
                return v
            raise RuntimeError(f"timed out waiting for {what}")

        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp)
            with patch.object(ep, "out", out_dir), \
                    self.fake_urlopen(fake_node), \
                    patch.object(ep, "adb", side_effect=fake_adb), \
                    patch.object(ep, "set_stream_music", side_effect=lambda *_: (cur.__setitem__(0, "zero"), (0, 15))[1]), \
                    patch.object(ep, "stream_music", side_effect=lambda: tuple(stream)), \
                    patch.object(ep, "press_volume_up", side_effect=lambda: fake_adb("shell", "input", "keyevent", "KEYCODE_VOLUME_UP")), \
                    patch.object(ep, "shot"), \
                    patch.object(ep, "lock_screen"), \
                    patch.object(ep, "until", side_effect=fake_until), \
                    patch.object(ep, "ui_nodes", return_value=[]), \
                    patch.object(ep, "log"), \
                    patch.object(ep.time, "sleep"):
                with self.assertRaisesRegex(RuntimeError, "phone-z:stopped.*stream ended"):
                    ep.media_controls("phone-z", {"id": 1, "title": "Tone"})
                self.assertTrue((out_dir / "zones-after-next.json").is_file())

    def test_media_controls_preserves_app_not_responding_on_next(self):
        import tempfile

        z_states = {
            "before": {"id": "phone-z", "name": "Phone", "output": "net:10.0.2.15:7790/audio", "transport": "playing", "queue_index": 0, "volume": {"percent": 0}, "now_playing": {"item": {"title": "Tone"}, "position_ms": 5000}},
            "paused": {"id": "phone-z", "name": "Phone", "output": "net:10.0.2.15:7790/audio", "transport": "paused", "queue_index": 0, "volume": {"percent": 7}, "now_playing": {"item": {"title": "Tone"}, "position_ms": 5000}},
            "zero": {"id": "phone-z", "name": "Phone", "output": "net:10.0.2.15:7790/audio", "transport": "paused", "queue_index": 0, "volume": {"percent": 0}, "now_playing": {"item": {"title": "Tone"}, "position_ms": 5000}},
            "vol1": {"id": "phone-z", "name": "Phone", "output": "net:10.0.2.15:7790/audio", "transport": "paused", "queue_index": 0, "volume": {"percent": 7}, "now_playing": {"item": {"title": "Tone"}, "position_ms": 5000}},
            "resumed": {"id": "phone-z", "name": "Phone", "output": "net:10.0.2.15:7790/audio", "transport": "playing", "queue_index": 0, "volume": {"percent": 0}, "now_playing": {"item": {"title": "Tone"}, "position_ms": 5000}},
        }
        cur = ["before"]
        stream = [0, 15]

        def fake_node(method, path, body=None, timeout=30):
            if method == "POST" and path.endswith("/transport"):
                cur[0] = "paused" if body.get("action") == "pause" else "resumed"
                return {}
            if method == "POST" and path.endswith("/volume"):
                stream[0] = 0
                cur[0] = "zero"
                return {}
            return [z_states[cur[0]]] if path == "/v1/zones" else z_states[cur[0]]

        def fake_until(what, fn, timeout=60, every=1.0):
            if "KEYCODE_MEDIA_NEXT" in what:
                raise ep.AppNotResponding("Odeion isn't responding")
            return fn() or (_ for _ in ()).throw(RuntimeError(what))

        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(ep, "out", Path(tmp)), \
                    self.fake_urlopen(fake_node), \
                    patch.object(ep, "adb", side_effect=lambda *a, **_: f"package={ep.PKG}\nactive=true\nstate=PlaybackState {{state=PLAYING(3)}}\nTone\n" if a[:3] == ("shell", "dumpsys", "media_session") else ""), \
                    patch.object(ep, "set_stream_music", side_effect=lambda *_: (cur.__setitem__(0, "zero"), (0, 15))[1]), \
                    patch.object(ep, "stream_music", side_effect=lambda: (stream.__setitem__(0, 1) or (1, 15) if cur[0] == "vol1" else tuple(stream))), \
                    patch.object(ep, "press_volume_up", side_effect=lambda: cur.__setitem__(0, "vol1")), \
                    patch.object(ep, "shot"), \
                    patch.object(ep, "lock_screen"), \
                    patch.object(ep, "until", side_effect=fake_until), \
                    patch.object(ep, "ui_nodes", return_value=[]), \
                    patch.object(ep, "log"), \
                    patch.object(ep.time, "sleep"):
                with self.assertRaises(ep.AppNotResponding):
                    ep.media_controls("phone-z", {"id": 1, "title": "Tone"})


class SystemKillTests(unittest.TestCase):
    """until_alive() and registered(since=...) for Play services kills."""

    def test_until_alive_breaks_immediately_on_system_kill(self):
        kill = (f"01-01 00:00:05.000 I/ActivityManager(  100): Killing 4123:{ep.PKG}/u0a191 (adj 0): "
                "depends on provider com.google.android.gms/.fonts.provider.FontsProvider in dying proc com.google.android.gms.persistent\n")
        now = [0.0]

        def sleep(secs):
            now[0] += secs

        with patch.object(ep, "logcat", return_value=kill), \
                patch.object(ep.time, "time", side_effect=lambda: now[0]), \
                patch.object(ep.time, "sleep", side_effect=sleep):
            with self.assertRaisesRegex(RuntimeError, "FontsProvider"):
                ep.until_alive("playback", lambda: None, seen=0, timeout=30)
        self.assertEqual(now[0], 0.0, "must not wait out the 30 s timeout when Android killed the app")

    def test_until_alive_times_out_when_no_kill_and_preserves_anr(self):
        now = [0.0]

        def sleep(secs):
            now[0] += secs

        with patch.object(ep, "logcat", return_value=""), \
                patch.object(ep.time, "time", side_effect=lambda: now[0]), \
                patch.object(ep.time, "sleep", side_effect=sleep):
            with self.assertRaisesRegex(RuntimeError, "timed out waiting for playback"):
                ep.until_alive("playback", lambda: None, seen=0, timeout=5)
        self.assertGreater(now[0], 5.0)

        with patch.object(ep, "logcat", return_value=""), \
                patch.object(ep.time, "time", side_effect=lambda: now[0]), \
                patch.object(ep.time, "sleep", side_effect=sleep):
            def raise_anr():
                raise ep.AppNotResponding("Odeion isn't responding")
            with self.assertRaises(ep.AppNotResponding):
                ep.until_alive("playback", raise_anr, seen=0, timeout=30)

    def test_registered_since_ignores_pre_kill_registration(self):
        first = "INFO player registered with the node address=10.0.2.16:7790 outputs=1\n"
        second = "INFO player registered with the node address=10.0.2.17:7790 outputs=1\n"
        with patch.object(ep, "logcat", return_value=first):
            self.assertIsNone(ep.registered(since=len(first)))
        with patch.object(ep, "logcat", return_value=first + second):
            self.assertEqual(ep.registered(since=len(first)), (True, "10.0.2.17:7790"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
