#!/usr/bin/env python3
"""Verify that a built Android APK disables cloud backup and device transfer
(`android:allowBackup="false"`, `android:fullBackupContent`, and
`android:dataExtractionRules` excluding every storage domain).

Runs against a built APK using `aapt2 dump xmltree`, or `--self-test` without
an Android SDK.
"""

import re
import shutil
import subprocess
import sys
from pathlib import Path

REQUIRED_DOMAINS = ("root", "file", "database", "sharedpref", "external")


def die(msg: str) -> None:
    print(f"::error::android-backup-check: {msg}", file=sys.stderr)
    raise SystemExit(1)


def parse_app_attrs(manifest_xmltree: str) -> dict[str, str]:
    """Extract `<application>` attributes from `aapt2 dump xmltree ... --file AndroidManifest.xml`."""
    lines = manifest_xmltree.splitlines()
    app_indent = None
    attr_indent = None
    attrs: dict[str, str] = {}
    for line in lines:
        stripped = line.lstrip(" ")
        indent = len(line) - len(stripped)
        if app_indent is None:
            if stripped.startswith("E: application "):
                app_indent = indent
            continue
        if indent <= app_indent:
            break
        if attr_indent is None and stripped.startswith("A: "):
            attr_indent = indent
        if attr_indent is not None and indent == attr_indent and stripped.startswith("A: "):
            # Format: A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=false
            # or:     A: android:allowBackup(0x01010280)=(type 0x12)0x0
            m = re.match(r"A:\s+(?:https?://[^:]+:|android:)?([A-Za-z0-9_]+)(?:\([^)]*\))?=(.+)$", stripped)
            if m:
                val = m.group(2).strip()
                raw = re.match(r'^"([^"]*)"\s*\(Raw:', val)
                attrs[m.group(1)] = raw.group(1) if raw else val
    if app_indent is None:
        raise ValueError("no <application> element in AndroidManifest.xml")
    return attrs


def check_manifest_xmltree(manifest_xmltree: str) -> tuple[str, str]:
    """Check `aapt2 dump xmltree` output of AndroidManifest.xml; return (data_extraction_ref, full_backup_ref)."""
    attrs = parse_app_attrs(manifest_xmltree)
    allow_backup = attrs.get("allowBackup")
    if allow_backup is None:
        raise ValueError("android:allowBackup is missing from <application>")
    if allow_backup not in ("false", "(type 0x12)0x0", "0x0"):
        raise ValueError(f"android:allowBackup must be false, got {allow_backup!r}")
    extract_ref = attrs.get("dataExtractionRules")
    if not extract_ref or not re.match(r"^@(?:0x[0-9a-fA-F]+|xml/\S+)$", extract_ref):
        raise ValueError(f"android:dataExtractionRules must be a resource reference, got {extract_ref!r}")
    backup_ref = attrs.get("fullBackupContent")
    if not backup_ref or not re.match(r"^@(?:0x[0-9a-fA-F]+|xml/\S+)$", backup_ref):
        raise ValueError(f"android:fullBackupContent must be a resource reference, got {backup_ref!r}")
    return extract_ref, backup_ref


def parse_xmltree_elements(xmltree: str) -> list[tuple[int, str, dict[str, str]]]:
    """Parse elements and attributes from `aapt2 dump xmltree` output."""
    out: list[tuple[int, str, dict[str, str]]] = []
    current_idx: int | None = None
    for line in xmltree.splitlines():
        stripped = line.lstrip(" ")
        indent = len(line) - len(stripped)
        if stripped.startswith("E: "):
            name = stripped[3:].split(" ", 1)[0]
            out.append((indent, name, {}))
            current_idx = len(out) - 1
        elif stripped.startswith("A: ") and current_idx is not None:
            m = re.match(r"A:\s+(?:https?://[^:]+:|android:)?([A-Za-z0-9_]+)(?:\([^)]*\))?=(.+)$", stripped)
            if m:
                val = m.group(2).strip()
                # Strip aapt2's ` (Raw: "...")` suffix and surrounding quotes.
                raw = re.match(r'^"([^"]*)"\s*\(Raw:', val)
                if raw:
                    val = raw.group(1)
                else:
                    val = val.strip('"')
                out[current_idx][2][m.group(1)] = val
    return out


def check_data_extraction_xmltree(xmltree: str) -> None:
    elements = parse_xmltree_elements(xmltree)
    if not elements or elements[0][1] != "data-extraction-rules":
        raise ValueError("root element is not <data-extraction-rules>")
    for section in ("cloud-backup", "device-transfer"):
        sec_idx = next((i for i, (_, name, _) in enumerate(elements) if name == section), None)
        if sec_idx is None:
            raise ValueError(f"missing <{section}> in dataExtractionRules")
        sec_indent = elements[sec_idx][0]
        excluded: set[str] = set()
        for indent, name, attrs in elements[sec_idx + 1 :]:
            if indent <= sec_indent:
                break
            if name == "include":
                raise ValueError(f"unexpected <include> inside <{section}>")
            if name == "exclude" and attrs.get("path") == ".":
                dom = attrs.get("domain")
                if dom:
                    excluded.add(dom)
        missing = [d for d in REQUIRED_DOMAINS if d not in excluded]
        if missing:
            raise ValueError(f"<{section}> does not exclude {missing} at path='.'")


def check_full_backup_xmltree(xmltree: str) -> None:
    elements = parse_xmltree_elements(xmltree)
    if not elements or elements[0][1] != "full-backup-content":
        raise ValueError("root element is not <full-backup-content>")
    excluded: set[str] = set()
    for _, name, attrs in elements[1:]:
        if name == "include":
            raise ValueError("unexpected <include> inside <full-backup-content>")
        if name == "exclude" and attrs.get("path") == ".":
            dom = attrs.get("domain")
            if dom:
                excluded.add(dom)
    missing = [d for d in REQUIRED_DOMAINS if d not in excluded]
    if missing:
        raise ValueError(f"<full-backup-content> does not exclude {missing} at path='.'")


def parse_xml_path_from_resources(dump_resources: str, res_ref: str, fallback: str) -> str:
    """Resolve `@0x7f...` (or `@xml/...`) to the APK file path via `aapt2 dump resources` output."""
    if not res_ref.startswith("@0x"):
        if res_ref.startswith("@xml/"):
            return f"res/{res_ref[1:]}.xml"
        return fallback
    res_id_re = re.compile(rf"\b{re.escape(res_ref[1:].lower())}\b")
    path_re = re.compile(r"(?:\(file\)\s+|\()(res/[^)\s]+\.xml)(?=\)|\s|$)")
    in_entry = False
    for line in dump_resources.splitlines():
        s = line.strip()
        if s.startswith("resource "):
            in_entry = bool(res_id_re.search(s.lower()))
            if not in_entry:
                continue
        if in_entry:
            m = path_re.search(s)
            if m:
                return m.group(1)
    return fallback


def resolve_xml_path_in_apk(aapt2: str, apk: Path, res_ref: str, fallback: str) -> str:
    """Resolve `@0x7f...` to the APK file path via `aapt2 dump resources`, or return fallback."""
    if not res_ref.startswith("@0x"):
        return parse_xml_path_from_resources("", res_ref, fallback)
    out = subprocess.check_output([aapt2, "dump", "resources", str(apk)], text=True)
    return parse_xml_path_from_resources(out, res_ref, fallback)


def check_apk(aapt2: str, apk: Path) -> None:
    manifest_tree = subprocess.check_output(
        [aapt2, "dump", "xmltree", str(apk), "--file", "AndroidManifest.xml"],
        text=True,
    )
    extract_ref, backup_ref = check_manifest_xmltree(manifest_tree)
    extract_path = resolve_xml_path_in_apk(
        aapt2, apk, extract_ref, "res/xml/odeion_data_extraction_rules.xml"
    )
    backup_path = resolve_xml_path_in_apk(aapt2, apk, backup_ref, "res/xml/odeion_backup_rules.xml")
    extract_tree = subprocess.check_output(
        [aapt2, "dump", "xmltree", str(apk), "--file", extract_path],
        text=True,
    )
    check_data_extraction_xmltree(extract_tree)
    backup_tree = subprocess.check_output(
        [aapt2, "dump", "xmltree", str(apk), "--file", backup_path],
        text=True,
    )
    check_full_backup_xmltree(backup_tree)
    print(f"android-backup-check: {apk.name} disables cloud backup and device transfer")


def self_test() -> None:
    good_manifest = """N: android=http://schemas.android.com/apk/res/android
  E: manifest (line=2)
    E: application (line=10)
      A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=(type 0x12)0x0
      A: http://schemas.android.com/apk/res/android:fullBackupContent(0x010104eb)=@0x7f130001
      A: http://schemas.android.com/apk/res/android:dataExtractionRules(0x0101063e)=@0x7f130000
      E: activity (line=20)
        A: android:name=".MainActivity"
"""
    good_extract = """E: data-extraction-rules (line=2)
  E: cloud-backup (line=3)
    E: exclude (line=4)
      A: domain="root" (Raw: "root")
      A: path="." (Raw: ".")
    E: exclude (line=5)
      A: domain="file" (Raw: "file")
      A: path="." (Raw: ".")
    E: exclude (line=6)
      A: domain="database" (Raw: "database")
      A: path="." (Raw: ".")
    E: exclude (line=7)
      A: domain="sharedpref" (Raw: "sharedpref")
      A: path="." (Raw: ".")
    E: exclude (line=8)
      A: domain="external" (Raw: "external")
      A: path="." (Raw: ".")
  E: device-transfer (line=10)
    E: exclude (line=11)
      A: domain="root" (Raw: "root")
      A: path="." (Raw: ".")
    E: exclude (line=12)
      A: domain="file" (Raw: "file")
      A: path="." (Raw: ".")
    E: exclude (line=13)
      A: domain="database" (Raw: "database")
      A: path="." (Raw: ".")
    E: exclude (line=14)
      A: domain="sharedpref" (Raw: "sharedpref")
      A: path="." (Raw: ".")
    E: exclude (line=15)
      A: domain="external" (Raw: "external")
      A: path="." (Raw: ".")
"""
    good_backup = """E: full-backup-content (line=2)
  E: exclude (line=3)
    A: domain="root" (Raw: "root")
    A: path="." (Raw: ".")
  E: exclude (line=4)
    A: domain="file" (Raw: "file")
    A: path="." (Raw: ".")
  E: exclude (line=5)
    A: domain="database" (Raw: "database")
    A: path="." (Raw: ".")
  E: exclude (line=6)
    A: domain="sharedpref" (Raw: "sharedpref")
    A: path="." (Raw: ".")
  E: exclude (line=7)
    A: domain="external" (Raw: "external")
    A: path="." (Raw: ".")
"""
    assert check_manifest_xmltree(good_manifest) == ("@0x7f130000", "@0x7f130001")
    check_data_extraction_xmltree(good_extract)
    check_full_backup_xmltree(good_backup)

    no_rules_manifest = """N: android=http://schemas.android.com/apk/res/android
  E: manifest (line=2)
    E: application (line=10)
      E: activity (line=20)
"""
    allow_true_manifest = good_manifest.replace("(type 0x12)0x0", "(type 0x12)0xffffffff")
    no_extract_manifest = "\n".join(
        l for l in good_manifest.splitlines() if "dataExtractionRules" not in l
    )
    for bad in (no_rules_manifest, allow_true_manifest, no_extract_manifest):
        try:
            check_manifest_xmltree(bad)
        except ValueError:
            pass
        else:
            raise AssertionError(f"expected failure for manifest:\n{bad}")

    no_transfer = good_extract.split("  E: device-transfer")[0]
    try:
        check_data_extraction_xmltree(no_transfer)
    except ValueError:
        pass
    else:
        raise AssertionError("expected failure when device-transfer is missing")

    # Resource path resolution: both multi-line and single-line `aapt2 dump resources` formats,
    # including R8 resource-shrunk paths (`res/cd.xml`), and word-boundary matching on resource IDs.
    res_multiline = """Package name=to.synonym.pubkymusic id=7f
  type xml id=13 entryCount=2
    resource 0x7f130000 xml/odeion_data_extraction_rules
      () (file) res/cd.xml type=XML
    resource 0x7f130001 xml/odeion_backup_rules
      () (file) res/xml/odeion_backup_rules.xml type=XML
"""
    assert (
        parse_xml_path_from_resources(
            res_multiline, "@0x7f130000", "res/xml/odeion_data_extraction_rules.xml"
        )
        == "res/cd.xml"
    )
    assert (
        parse_xml_path_from_resources(res_multiline, "@0x7f130001", "res/xml/fallback.xml")
        == "res/xml/odeion_backup_rules.xml"
    )
    res_singleline = (
        "resource 0x7f130000 xml/(name removed) () (file) res/ab.xml type=XML\n"
        "resource 0x7f1300001 xml/other () (file) res/zz.xml type=XML\n"
    )
    assert parse_xml_path_from_resources(res_singleline, "@0x7f130000", "fallback") == "res/ab.xml"
    assert parse_xml_path_from_resources(res_singleline, "@0x7f1300001", "fallback") == "res/zz.xml"
    assert parse_xml_path_from_resources("", "@xml/custom_rules", "fallback") == "res/xml/custom_rules.xml"
    print("android-backup-check: self-test ok")


def main() -> None:
    if len(sys.argv) == 2 and sys.argv[1] == "--self-test":
        self_test()
        return
    if len(sys.argv) < 2:
        die("usage: android-backup-check.py [--self-test | <apk> [aapt2]]")
    apk = Path(sys.argv[1])
    aapt2 = sys.argv[2] if len(sys.argv) >= 3 else shutil.which("aapt2")
    if not aapt2:
        die("aapt2 not found on PATH and not passed as argv[2]")
    try:
        check_apk(aapt2, apk)
    except (ValueError, subprocess.CalledProcessError) as e:
        die(str(e))


if __name__ == "__main__":
    main()
