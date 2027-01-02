#!/usr/bin/env python3
"""The .aab (for Google Play) has neither the self-updater (`--without-updater`) nor Option B
phone-mode YouTube (`--without-youtube` and no `phone-youtube` feature). The APK given for
comparison must carry both, proving the check can detect them. Used by release.yml and
android.yml (update).

Usage: aab-check.py <gradle outputs dir> <an APK built with the updater and Option B YouTube>
"""
import sys
import zipfile
from pathlib import Path

outputs, apk = Path(sys.argv[1]), Path(sys.argv[2])
UPDATER_CLASS = b"pubkymusic/AppUpdate;"
YOUTUBE_CLASS = b"pubkymusic/YoutubeAssets;"
NATIVE_MARKER = b"phone youtube: worker init"


def die(msg):
    print(f"::error::aab-check: {msg}")
    sys.exit(1)


aabs = sorted(outputs.glob("bundle/**/*release*.aab"))
if len(aabs) != 1:
    die(f"expected one release .aab under {outputs}/bundle, found {[str(a) for a in aabs]}")
with zipfile.ZipFile(aabs[0]) as z:
    names = z.namelist()
    manifest = z.read("base/manifest/AndroidManifest.xml")
    dex = b"".join(z.read(n) for n in names if n.startswith("base/dex/") and n.endswith(".dex"))
    native_libs = b"".join(
        z.read(n) for n in names if n.startswith("base/lib/") and n.endswith("libpm_desktop_lib.so")
    )
if b"android.permission.INTERNET" not in manifest:
    die("cannot read the .aab's manifest (no INTERNET permission found)")
if b"REQUEST_INSTALL_PACKAGES" in manifest:
    die("the .aab asks for REQUEST_INSTALL_PACKAGES")
if not dex:
    die("the .aab has no dex files")
if UPDATER_CLASS in dex:
    die("the .aab has the AppUpdate class")
if YOUTUBE_CLASS in dex:
    die("the .aab has the YoutubeAssets class")
py_assets = [n for n in names if n.startswith("base/assets/python/")]
if py_assets:
    die(f"the .aab contains Python/yt-dlp assets: {py_assets[:4]}")
py_libs = [
    n for n in names if n.startswith("base/lib/") and Path(n).name.startswith(("libpython", "libpy_"))
]
if py_libs:
    die(f"the .aab contains Python native libraries: {py_libs[:4]}")
if not native_libs:
    die("the .aab has no libpm_desktop_lib.so")
if NATIVE_MARKER in native_libs:
    die("the .aab's libpm_desktop_lib.so still contains the Option B YouTube runtime")
for attr in (b"allowBackup", b"dataExtractionRules", b"fullBackupContent"):
    if attr not in manifest:
        die(f"the .aab's manifest is missing {attr.decode()}")
for xml_name in ("odeion_data_extraction_rules.xml", "odeion_backup_rules.xml"):
    if not any(n.endswith(xml_name) for n in names):
        die(f"the .aab is missing {xml_name}")

with zipfile.ZipFile(apk) as z:
    apk_names = z.namelist()
    apk_dex = b"".join(z.read(n) for n in apk_names if n.endswith(".dex"))
    apk_manifest = z.read("AndroidManifest.xml")
    apk_native = b"".join(
        z.read(n) for n in apk_names if n.startswith("lib/") and n.endswith("libpm_desktop_lib.so")
    )
if UPDATER_CLASS not in apk_dex:
    die(f"{apk} has no AppUpdate class either: this check cannot see it")
if "REQUEST_INSTALL_PACKAGES".encode("utf-16-le") not in apk_manifest and b"REQUEST_INSTALL_PACKAGES" not in apk_manifest:
    die(f"{apk} does not ask for REQUEST_INSTALL_PACKAGES either: this check cannot see it")
if YOUTUBE_CLASS not in apk_dex:
    die(f"{apk} has no YoutubeAssets class either: this check cannot see it")
if "assets/python/yt-dlp" not in apk_names:
    die(f"{apk} has no assets/python/yt-dlp either: this check cannot see it")
if not any(n.startswith("lib/") and Path(n).name.startswith("libpython") for n in apk_names):
    die(f"{apk} has no libpython*.so either: this check cannot see it")
if NATIVE_MARKER not in apk_native:
    die(f"{apk} has no Option B YouTube marker in libpm_desktop_lib.so: this check cannot see it")

print(
    f"aab-check: {aabs[0].name} omits updater and Option B YouTube ({apk.name} includes both)"
)
