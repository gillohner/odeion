#!/usr/bin/env python3
"""Download, verify, strip, and stage official PEP 738 Python 3.14 Android runtimes + pure-Python yt-dlp.

Option B (APK-only YouTube in phone mode): never committed to git and excluded from `.aab`
builds (`tools/release/android-patch.py --without-youtube`).
- Python 3.14.11 Android builds (PSF-2.0): https://www.python.org/downloads/android/
- yt-dlp zipimport pure-Python bundle (The Unlicense, includes yt-dlp-ejs 0.9.0 Unlicense/MIT/ISC):
  https://github.com/yt-dlp/yt-dlp/releases
"""
from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path

PYTHON_VERSION = "3.14.11"
YTDLP_TAG = "2026.12.12"
MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024
MAX_DOWNLOAD_SECONDS = 300

ARTIFACTS = {
    "aarch64": (
        f"https://www.python.org/ftp/python/{PYTHON_VERSION}/python-{PYTHON_VERSION}-aarch64-linux-android.tar.gz",
        f"python-{PYTHON_VERSION}-aarch64-linux-android.tar.gz",
        "7d4ee7897a964d7045a4f0938d19491583a5e747165d69ad25dfa038189e8ab4",
        "arm64-v8a",
    ),
    "x86_64": (
        f"https://www.python.org/ftp/python/{PYTHON_VERSION}/python-{PYTHON_VERSION}-x86_64-linux-android.tar.gz",
        f"python-{PYTHON_VERSION}-x86_64-linux-android.tar.gz",
        "01b813a6500a0408a5294883dec293ccd8aff1c8a906e4701aa097176c4b0cd0",
        "x86_64",
    ),
}

YTDLP_URL = f"https://github.com/yt-dlp/yt-dlp/releases/download/{YTDLP_TAG}/yt-dlp"
YTDLP_SHA256 = "64dc23fcd1838b1c085d20b4e60c63add7d8847f93348f58f28dc91ddf9a07cf"

# Essential pure-C extension modules needed by yt-dlp + zipimport stdlib (no OpenSSL/sqlite/ctypes/test).
KEEP_DYNLOAD = (
    "_asyncio",
    "_bisect",
    "_blake2",
    "_bz2",
    "_elementtree",
    "_heapq",
    "_hmac",
    "_json",
    "_lzma",
    "_md5",
    "_posixsubprocess",
    "_queue",
    "_random",
    "_sha1",
    "_sha2",
    "_sha3",
    "_socket",
    "_statistics",
    "_struct",
    "_zoneinfo",
    "array",
    "binascii",
    "cmath",
    "fcntl",
    "math",
    "mmap",
    "pyexpat",
    "resource",
    "select",
    "termios",
    "unicodedata",
    "zlib",
)

DROP_STDLIB_DIRS = {
    "__pycache__",
    "config-3.14-aarch64-linux-android",
    "config-3.14-x86_64-linux-android",
    "ensurepip",
    "idlelib",
    "lib-dynload",
    "pydoc_data",
    "test",
    "tkinter",
    "turtledemo",
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_download(url: str, dest: Path, expected_sha256: str) -> None:
    if dest.is_file() and sha256_file(dest) == expected_sha256:
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "odeion-android-build/1"})
    deadline = time.monotonic() + MAX_DOWNLOAD_SECONDS
    total = 0
    try:
        with urllib.request.urlopen(req, timeout=180) as resp, part.open("wb") as out:
            while True:
                if time.monotonic() > deadline:
                    raise SystemExit(f"download timed out after {MAX_DOWNLOAD_SECONDS}s: {url}")
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_DOWNLOAD_BYTES:
                    raise SystemExit(f"download exceeded {MAX_DOWNLOAD_BYTES} byte limit: {url}")
                out.write(chunk)
        got = sha256_file(part)
        if got != expected_sha256:
            raise SystemExit(f"checksum mismatch for {url}: got {got}, expected {expected_sha256}")
        part.replace(dest)
    except BaseException:
        part.unlink(missing_ok=True)
        raise


def llvm_strip() -> Path | None:
    ndk = os.environ.get("NDK_HOME") or os.environ.get("ANDROID_NDK_LATEST_HOME")
    if not ndk:
        android_home = os.environ.get("ANDROID_HOME")
        if android_home and Path(android_home, "ndk").is_dir():
            versions = sorted(Path(android_home, "ndk").iterdir())
            if versions:
                ndk = str(versions[-1])
    if not ndk:
        return None
    cand = Path(ndk) / "toolchains" / "llvm" / "prebuilt" / "linux-x86_64" / "bin" / "llvm-strip"
    return cand if cand.is_file() else None


def add_tree_to_zip(zf: zipfile.ZipFile, py_lib_dir: Path, seen: set[str], only_sysconfig: bool = False) -> None:
    for p in sorted(py_lib_dir.rglob("*")):
        if p.is_dir():
            continue
        rel = p.relative_to(py_lib_dir)
        if any(part in DROP_STDLIB_DIRS for part in rel.parts):
            continue
        if p.suffix in {".pyc", ".whl", ".a", ".exe"}:
            continue
        arc = rel.as_posix()
        if only_sysconfig and not (arc.startswith("_sysconfig") and len(rel.parts) == 1):
            continue
        if arc in seen:
            continue
        seen.add(arc)
        zi = zipfile.ZipInfo(arc, date_time=(1980, 1, 1, 0, 0, 0))
        zi.compress_type = zipfile.ZIP_DEFLATED
        zf.writestr(zi, p.read_bytes())


def stage(desktop_root: Path, abis: list[str]) -> None:
    cache = desktop_root / ".python-android-cache"
    dl = cache / "downloads"
    stage_dir = cache / "stage"
    app_main = desktop_root / "gen" / "android" / "app" / "src" / "main"
    if not (app_main.parent.parent / "build.gradle.kts").exists():
        raise SystemExit(f"Android project missing under {desktop_root / 'gen' / 'android'}")

    strip_bin = llvm_strip()
    ytdlp_dl = dl / f"yt-dlp-{YTDLP_TAG}"
    ensure_download(YTDLP_URL, ytdlp_dl, YTDLP_SHA256)

    assets_py = app_main / "assets" / "python"
    assets_py.mkdir(parents=True, exist_ok=True)
    shutil.copy2(ytdlp_dl, assets_py / "yt-dlp")

    stage_dir.mkdir(parents=True, exist_ok=True)
    out_zip = stage_dir / "python314.zip"
    tmp_zip = stage_dir / "python314.zip.part"
    seen_entries: set[str] = set()
    zf = zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9)
    first_arch = True
    try:
        for arch in abis:
            if arch not in ARTIFACTS:
                raise SystemExit(f"unsupported arch {arch}")
            url, fname, want_sha, abi = ARTIFACTS[arch]
            tgz = dl / fname
            ensure_download(url, tgz, want_sha)

            jni_abi = app_main / "jniLibs" / abi
            jni_abi.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix=f"py-{arch}-") as tmp:
                tmp_p = Path(tmp)
                with tarfile.open(tgz, "r:gz") as tf:
                    wanted = [m for m in tf.getmembers() if m.name.startswith("./prefix/lib/") or m.name.startswith("prefix/lib/")]
                    tf.extractall(tmp_p, members=wanted, filter="data")
                lib_dir = tmp_p / "prefix" / "lib"
                py_dir = lib_dir / f"python{PYTHON_VERSION.rsplit('.', 1)[0]}"

                # Include stdlib from first arch + arch-specific _sysconfig* files from every arch.
                add_tree_to_zip(zf, py_dir, seen_entries, only_sysconfig=not first_arch)
                first_arch = False

                libpy_out = jni_abi / "libpython3.14.so"
                shutil.copy2(lib_dir / "libpython3.14.so", libpy_out)
                if strip_bin:
                    subprocess.run([str(strip_bin), "--strip-unneeded", str(libpy_out)], check=True)

                dyn = py_dir / "lib-dynload"
                for mod in KEEP_DYNLOAD:
                    matches = list(dyn.glob(f"{mod}.cpython-314-*.so"))
                    if not matches:
                        raise SystemExit(f"missing {mod} in {dyn}")
                    out_so = jni_abi / f"libpy_{mod}.so"
                    shutil.copy2(matches[0], out_so)
                    if strip_bin:
                        subprocess.run([str(strip_bin), "--strip-unneeded", str(out_so)], check=True)
    finally:
        zf.close()
    tmp_zip.replace(out_zip)

    shutil.copy2(out_zip, assets_py / "python314.zip")
    stamp = hashlib.sha256(
        f"{PYTHON_VERSION}:{YTDLP_TAG}:".encode()
        + (assets_py / "python314.zip").read_bytes()
        + (assets_py / "yt-dlp").read_bytes()
    ).hexdigest()[:16]
    (assets_py / "stamp").write_text(stamp + "\n")
    print(f"android-python-bundle: staged {','.join(abis)} (stamp={stamp})")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("desktop_root", nargs="?", default="crates/pm-desktop")
    p.add_argument("--arch", action="append", default=[])
    args = p.parse_args()
    abis = args.arch or ["aarch64", "x86_64"]
    stage(Path(args.desktop_root), abis)


if __name__ == "__main__":
    main()
