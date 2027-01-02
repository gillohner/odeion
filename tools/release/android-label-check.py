#!/usr/bin/env python3
"""Runs tools/release/android-patch.py on a small, fictional stand-in for the project
`tauri android init` generates, and checks the Odeion names without changing an identity
(docs/branding-compatibility.md):

- the launcher label and the activity title are Odeion;
- the application id (`to.synonym.pubkymusic`) and the Kotlin package stay, so an installed app
  updates in place, keeping its sign-ins and downloads;
- the player notification says Odeion; the Application class keeps its name;
- MainActivity takes USB_DEVICE_ATTACHED for audio-class devices (a USB DAC's permission lasts).

No Android SDK needed; a real build is release.yml's android job.

    python3 -I tools/release/android-label-check.py [scratch dir]
"""

import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
problems = []


def check(ok, what):
    print(f"{'ok  ' if ok else 'FAIL'} {what}")
    if not ok:
        problems.append(what)


base = Path(tempfile.mkdtemp(prefix="odeion-android-", dir=sys.argv[1] if len(sys.argv) > 1 else None))
try:
    root = base / "pm-desktop"
    app = root / "gen" / "android" / "app"
    java = app / "src" / "main" / "java" / "to" / "synonym" / "pubkymusic"
    values = app / "src" / "main" / "res" / "values"
    for d in (java, values):
        d.mkdir(parents=True)
    # Fictional fixture in the shape of Tauri 2's Android template
    shutil.copy(REPO / "crates" / "pm-desktop" / "Cargo.lock", root / "Cargo.lock")
    (app / "build.gradle.kts").write_text(
        'android {\n    defaultConfig {\n        applicationId = "to.synonym.pubkymusic"\n'
        '        manifestPlaceholders["usesCleartextTraffic"] = "false"\n    }\n}\n'
        'dependencies {\n    implementation("androidx.webkit:webkit:1.12.1")\n}\n'
    )
    (app / "src" / "main" / "AndroidManifest.xml").write_text(
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n'
        '    <uses-permission android:name="android.permission.INTERNET" />\n'
        '    <application\n        android:label="@string/app_name"\n'
        '        android:usesCleartextTraffic="${usesCleartextTraffic}">\n'
        '        <activity\n            android:launchMode="singleTask"\n'
        '            android:label="@string/main_activity_title"\n'
        '            android:name=".MainActivity"\n            android:exported="true">\n'
        "            <intent-filter>\n"
        '                <action android:name="android.intent.action.MAIN" />\n'
        '                <category android:name="android.intent.category.LAUNCHER" />\n'
        "            </intent-filter>\n        </activity>\n"
        "    </application>\n</manifest>\n"
    )
    (values / "themes.xml").write_text(
        '<resources>\n    <style name="Theme.pubky_music" parent="Theme.MaterialComponents.DayNight.NoActionBar">\n'
        "    </style>\n</resources>\n"
    )
    (java / "MainActivity.kt").write_text(
        "package to.synonym.pubkymusic\n\nclass MainActivity : TauriActivity() {\n"
        "  override fun onCreate(savedInstanceState: android.os.Bundle?) {\n"
        "    super.onCreate(savedInstanceState)\n  }\n}\n"
    )
    (values / "strings.xml").write_text(
        "<resources>\n    <string name=\"app_name\">Pubky Music</string>\n"  # compat: pre-Odeion template output
        "    <string name=\"main_activity_title\">Pubky Music</string>\n</resources>\n"  # compat: pre-Odeion
    )
    r = subprocess.run([sys.executable, "-I", str(HERE / "android-patch.py"), str(root)], capture_output=True, text=True)
    check(r.returncode == 0, f"android-patch.py runs ({r.stderr.strip()[:200]})")
    strings = (values / "strings.xml").read_text()
    check('<string name="app_name">Odeion</string>' in strings, "the launcher label is Odeion")
    check('<string name="main_activity_title">Odeion</string>' in strings, "the activity title is Odeion")
    check("Pubky Music" not in strings, "no old name in strings.xml")  # compat: pre-Odeion name must be gone
    check('applicationId = "to.synonym.pubkymusic"' in (app / "build.gradle.kts").read_text(),
          "the application id is unchanged (an installed app updates in place)")
    service = (java / "PlayerService.kt").read_text()
    check(service.startswith("// ") and "package to.synonym.pubkymusic" in service, "the service keeps its package")
    check('.setContentTitle("Odeion")' in service, "the player notification says Odeion")
    crash = (java / "CrashReport.kt").read_text()
    check('"Odeion $version on' in crash, "the crash report says Odeion")
    desktop_lib = (HERE.parent.parent / "crates/pm-desktop/src/lib.rs").read_text()
    check('"Odeion crash report"' in desktop_lib, "the Android crash mail subject says Odeion")
    manifest = (app / "src" / "main" / "AndroidManifest.xml").read_text()
    check('android:name=".PubkyMusicApp"' in manifest, "the Application class keeps its name")
    check('android:allowBackup="false"' in manifest, "Android Auto Backup is disabled")
    check('android:fullBackupContent="@xml/odeion_backup_rules"' in manifest, "fullBackupContent excludes app storage")
    check('android:dataExtractionRules="@xml/odeion_data_extraction_rules"' in manifest, "dataExtractionRules excludes cloud backup and device transfer")
    check(
        all(
            attr in manifest
            for attr in (
                "android:allowBackup",
                "android:fullBackupContent",
                "android:dataExtractionRules",
            )
        )
        and "tools:replace=" in manifest,
        "manifest sets tools:replace for backup and data extraction attributes",
    )
    backup_xml = app / "src" / "main" / "res" / "xml" / "odeion_backup_rules.xml"
    extract_xml = app / "src" / "main" / "res" / "xml" / "odeion_data_extraction_rules.xml"
    check(backup_xml.exists() and '<exclude domain="root" path="." />' in backup_xml.read_text(), "odeion_backup_rules.xml excludes root")
    check(
        extract_xml.exists()
        and "<cloud-backup>" in extract_xml.read_text()
        and "<device-transfer>" in extract_xml.read_text()
        and '<exclude domain="root" path="." />' in extract_xml.read_text(),
        "odeion_data_extraction_rules.xml excludes cloud-backup and device-transfer",
    )
    activity = manifest[manifest.index('android:name=".MainActivity"'):]
    activity = activity[: activity.index("</activity>")]
    usb = "android.hardware.usb.action.USB_DEVICE_ATTACHED"
    check(f'<action android:name="{usb}" />' in activity
          and 'android:resource="@xml/usb_audio_devices"' in activity
          and "android.intent.category.LAUNCHER" in activity,
          "MainActivity takes USB_DEVICE_ATTACHED (with its device filter), and stays the launcher")
    devices = app / "src" / "main" / "res" / "xml" / "usb_audio_devices.xml"
    check(devices.exists() and '<usb-device class="1" />' in devices.read_text(),
          "the device filter is audio class (1)")
    check(manifest.count(usb) == 2, "the filter and its meta-data, once")
    check('android:launchMode="singleTask"' in manifest, "MainActivity keeps launchMode=singleTask")
    check(
        '<action android:name="android.intent.action.VIEW" />' in activity
        and '<category android:name="android.intent.category.DEFAULT" />' in activity
        and '<category android:name="android.intent.category.BROWSABLE" />' in activity
        and '<data android:scheme="odeion" android:host="ring" />' in activity
        and '<data android:scheme="odeion" android:host="qobuz" />' in activity,
        "MainActivity takes odeion://ring and odeion://qobuz (VIEW, DEFAULT, BROWSABLE)",
    )
    player_svc = (java / "PlayerService.kt").read_text()
    check("fun holdSignIn(" in player_svc, "PlayerService exposes holdSignIn")
    ring_return = (java / "RingReturn.kt").read_text()
    check("package to.synonym.pubkymusic" in ring_return, "RingReturn keeps its package")
    main_act = (java / "MainActivity.kt").read_text()
    check("RingReturn.handle(intent)" in main_act and "onNewIntent" in main_act, "MainActivity passes new intents to RingReturn")
    check("fun takePress(" in main_act and "dispatchTouchEvent" in main_act and "dispatchKeyEvent" in main_act,
          "MainActivity notes the presses an update from Settings needs")
    again = subprocess.run([sys.executable, "-I", str(HERE / "android-patch.py"), str(root)], capture_output=True, text=True)
    check(again.returncode == 0 and "already patched" in again.stdout, "a second run changes nothing")
    check((app / "src" / "main" / "AndroidManifest.xml").read_text() == manifest, "the manifest unchanged by it")
finally:
    shutil.rmtree(base, ignore_errors=True)

print(f"\n{len(problems)} problem(s)")
sys.exit(1 if problems else 0)
