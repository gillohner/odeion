#!/usr/bin/env python3
"""Phone mode on an Android emulator (CI: android.yml, phone mode): the app with no node.

The APK is built with the `phone-mode-fixture` feature (never in releases): phone mode is already
chosen (Pubky Ring is skipped; the real sign-in is the node's Ring code, checked by the ring
probe), a TIDAL full-tracks session is seeded on the phone, and TIDAL is reached at a stand-in on
this runner (127.0.0.1:18490 on the emulator, through `adb reverse`). The stand-in answers TIDAL's
v1 API the way TIDAL does (search, album, playback info with a BTS manifest) and serves a 30 s FLAC
it writes itself.

The app must open phone mode by itself (no connect form, no node anywhere), show its own web UI,
find the song by searching in the page, and play it when its row is tapped: the app's own player
logs `playing /v1/sources/tidal/stream/<id>` with a path, then plays in real time. The stand-in
must have been asked with the seeded session only (bearer), and the log must carry no token.

Usage: android-phone-mode.py [--recents-optional] <apk> <out dir>
       android-phone-mode.py --self-test   (the FLAC writer and the stand-in; no adb)
"""
import base64
import csv
import html
import http.server
import io
import json
import math
import re
import shutil
import struct
import subprocess
import sys
import threading
import time
import zlib
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
import xml.etree.ElementTree as ET

PKG = "to.synonym.pubkymusic"
PORT = 18490
# What the fixture build seeds as the person's TIDAL session (crates/pm-desktop/src/phone.rs)
TOKEN = "phone-mode-fixture-token"
TRACK = 1001
ALBUM = 501
TITLE = "Fixture Tone"
TRACKS = [
    (1001, TITLE, 18),
    (1002, "Second Fixture Song", 14),
    (1003, "Third Slow Stream", 14),
    (1004, "Fourth Carry On", 25),
    (1005, "Fifth Steady Song", 180),
]
ALBUM_IDLE = 502
TRACK_IDLE = (2001, "Slow Idle Song", 35)
ALBUM_SWITCH = 503
TRACK_SWITCH = (2002, "Slow Switch Song", 40)
ALBUM_STEADY = 504
TRACK_STEADY = (2004, "Steady Tap Song", 180)
ALBUM_TAP = 505
TRACK_TAP = (2003, "Slow Tap Song", 40)
SLOW_LOAD_DELAY = 12.5
_ARGS = [a for a in sys.argv[1:] if a != "--recents-optional"]
RECENTS_OPTIONAL = "--recents-optional" in sys.argv[1:]
SELF_TEST = _ARGS == ["--self-test"]
if not SELF_TEST:
    apk, out = _ARGS[0], Path(_ARGS[1])
    out.mkdir(parents=True, exist_ok=True)


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


# ---- a FLAC file, written here (VERBATIM subframes: plain, valid, no encoder needed) ----

def crc8(data):
    c = 0
    for b in data:
        c ^= b
        for _ in range(8):
            c = ((c << 1) ^ 0x07) & 0xFF if c & 0x80 else (c << 1) & 0xFF
    return c


def crc16(data):
    c = 0
    for b in data:
        c ^= b << 8
        for _ in range(8):
            c = ((c << 1) ^ 0x8005) & 0xFFFF if c & 0x8000 else (c << 1) & 0xFFFF
    return c


def utf8_number(n):
    """FLAC's frame number: UTF-8's encoding of an integer (31 bits at most)."""
    if n < 0x80:
        return bytes([n])
    out = []
    while True:
        out.insert(0, 0x80 | (n & 0x3F))
        n >>= 6
        lead_bits = 7 - len(out) - 1
        if n < (1 << lead_bits):
            mark = (0xFF << (8 - len(out) - 1)) & 0xFF
            out.insert(0, mark | n)
            return bytes(out)


def flac(seconds=30, rate=44100, block=4096, freq=440, level=2000):
    """16-bit stereo FLAC of a quiet sine, fixed blocks of `block` samples."""
    total = seconds * rate
    info = struct.pack(">HH", block, block) + b"\x00\x00\x00" + b"\x00\x00\x00"
    # sample rate (20) | channels-1 (3) | bits-1 (5) | total samples (36)
    packed = (rate << 44) | (1 << 41) | (15 << 36) | total
    info += packed.to_bytes(8, "big") + bytes(16)
    head = b"fLaC" + bytes([0x80]) + len(info).to_bytes(3, "big") + info
    frames = []
    for number, start in enumerate(range(0, total, block)):
        n = min(block, total - start)
        code = 0xC if n == 4096 else 0x7
        hdr = bytes([0xFF, 0xF8, (code << 4) | 0x9, (0x1 << 4) | (0x4 << 1)]) + utf8_number(number)
        if code == 0x7:
            hdr += struct.pack(">H", n - 1)
        hdr += bytes([crc8(hdr)])
        samples = [int(level * math.sin(2 * math.pi * freq * (start + i) / rate)) for i in range(n)]
        body = struct.pack(f">{n}h", *samples)
        frame = hdr + b"\x02" + body + b"\x02" + body
        frames.append(frame + struct.pack(">H", crc16(frame)))
    return head + b"".join(frames)


# ---- the stand-in TIDAL --------------------------------------------------------------------------

ASKED = []
FREE_ASKED = []
STATE_LOCK = threading.Lock()
PLAYBACKINFO_STARTED = {}
MEDIA_FINISHED = {}
JAMENDO_TRACK = 1369762
JAMENDO_TITLE = "Jamendo Fixture Tone"
JAMENDO_SECS = 14
PODCAST_FEED = "/podcasts/fixture.xml"
RADIO_STATION_ID = "rb-fixture-1"
PODCAST_EP_ID = "ep-fixture-1"


def radio_podcasts_answers(path, query):
    """Internet radio & Podcasts fixture answers for phone mode CI."""
    base = f"http://127.0.0.1:{PORT}"
    if path == "/json/stations/search":
        with STATE_LOCK:
            FREE_ASKED.append(path)
        term = (query.get("name") or [""])[0].strip().lower()
        if "jazz" in term or "fixture" in term:
            return 200, [{
                "stationuuid": RADIO_STATION_ID,
                "name": "Fixture Radio Jazz",
                "url_resolved": f"{base}/media/tone-{TRACK}.flac",
                "url": f"{base}/media/tone-{TRACK}.flac",
                "homepage": "https://jazz.example/",
                "favicon": "",
                "tags": "jazz,live",
                "countrycode": "FR",
                "codec": "FLAC",
                "bitrate": 1411,
                "votes": 42,
            }]
        return 200, []
    if path == "/somafm/channels.json":
        with STATE_LOCK:
            FREE_ASKED.append(path)
        return 200, {"channels": [{
            "id": "groovesalad",
            "title": "Groove Salad",
            "description": "Ambient chill",
            "genre": "ambient",
            "image": "",
            "playlists": [{"url": f"{base}/media/tone-{TRACK}.flac", "format": "flac", "quality": "highest"}],
        }]}
    if path == "/search":
        with STATE_LOCK:
            FREE_ASKED.append(path)
        term = (query.get("term") or [""])[0].strip().lower()
        if "synth" in term or "podcast" in term:
            return 200, {"results": [{
                "collectionId": 9001,
                "collectionName": "Fixture Podcast Show",
                "artistName": "Fixture Host",
                "feedUrl": f"{base}{PODCAST_FEED}",
                "artworkUrl600": "",
            }]}
        return 200, {"results": []}
    return None


def free_answers(path, query):
    """Jamendo, Internet Archive, Audius, Radio, and Podcasts answers."""
    rp = radio_podcasts_answers(path, query)
    if rp is not None:
        return rp
    base = f"http://127.0.0.1:{PORT}"
    if path in ("/albums/", "/tracks/"):
        with STATE_LOCK:
            FREE_ASKED.append(path)
        if query.get("id") == [str(JAMENDO_TRACK)] or "jamendo" in (query.get("search") or [""])[0].lower():
            return 200, {
                "headers": {"status": "success"},
                "results": [{
                    "id": str(JAMENDO_TRACK),
                    "name": JAMENDO_TITLE,
                    "duration": JAMENDO_SECS,
                    "artist_name": "Fixture Composer",
                    "album_name": "Jamendo Fixture Album",
                    "album_id": "164070",
                    "releasedate": "2026-11-21",
                    "position": 1,
                    "audio": f"{base}/media/jamendo-{JAMENDO_TRACK}.flac",
                    "license_ccurl": "https://creativecommons.org/licenses/by/4.0/",
                    "shareurl": f"https://www.jamendo.com/track/{JAMENDO_TRACK}",
                }],
            }
        return 200, {"headers": {"status": "success"}, "results": []}
    if path == "/advancedsearch.php":
        with STATE_LOCK:
            FREE_ASKED.append(path)
        return 200, {"response": {"docs": []}}
    if path.startswith("/metadata/"):
        with STATE_LOCK:
            FREE_ASKED.append(path)
        return 404, {"error": "not found"}
    if path == "/v1/tracks/search":
        with STATE_LOCK:
            FREE_ASKED.append(path)
        return 200, {"data": []}
    return None


def answers(path, query, auth):
    """TIDAL's v1 answers for stand-in albums and tracks; `None` for anything else (404)."""
    with STATE_LOCK:
        ASKED.append((path, auth))
    if auth != f"Bearer {TOKEN}":
        return 401, {"userMessage": "not signed in"}
    base = f"http://127.0.0.1:{PORT}"

    def make_album(aid, title):
        return {"id": aid, "title": title, "cover": None, "releaseDate": "2026-11-21",
                "artists": [{"id": 7, "name": "Fixture Artist"}], "type": "ALBUM"}

    def make_song(tid, title, secs, no, album):
        return {"id": tid, "title": title, "duration": secs, "trackNumber": no,
                "isrc": f"QZFIX260{tid % 1000:03d}", "album": album,
                "artists": [{"id": 7, "name": "Fixture Artist"}], "streamReady": True,
                "audioQuality": "LOSSLESS"}

    album_main = make_album(ALBUM, "Phone Fixture")
    album_idle = make_album(ALBUM_IDLE, "Slow Idle Album")
    album_switch = make_album(ALBUM_SWITCH, "Slow Switch Album")
    album_steady = make_album(ALBUM_STEADY, "Steady Tap Album")
    album_tap = make_album(ALBUM_TAP, "Slow Tap Album")

    album_songs = {
        ALBUM: [make_song(tid, title, secs, i + 1, album_main) for i, (tid, title, secs) in enumerate(TRACKS)],
        ALBUM_IDLE: [make_song(*TRACK_IDLE, 1, album_idle)],
        ALBUM_SWITCH: [make_song(*TRACK_SWITCH, 1, album_switch)],
        ALBUM_STEADY: [make_song(*TRACK_STEADY, 1, album_steady)],
        ALBUM_TAP: [make_song(*TRACK_TAP, 1, album_tap)],
    }
    albums = {
        ALBUM: album_main,
        ALBUM_IDLE: album_idle,
        ALBUM_SWITCH: album_switch,
        ALBUM_STEADY: album_steady,
        ALBUM_TAP: album_tap,
    }
    by_id = {int(s["id"]): s for songs in album_songs.values() for s in songs}

    if path == "/v1/sessions":
        return 200, {"userId": 1, "countryCode": "US", "sessionId": "fixture"}
    if path == "/v1/search":
        q = (query.get("query") or [""])[0].strip().lower()
        if "idle" in q:
            return 200, {"artists": {"items": []}, "albums": {"items": [album_idle]}, "tracks": {"items": []}}
        if "switch" in q:
            return 200, {"artists": {"items": []}, "albums": {"items": [album_switch]}, "tracks": {"items": []}}
        if "steady" in q:
            return 200, {"artists": {"items": []}, "albums": {"items": [album_steady]}, "tracks": {"items": []}}
        if "tap" in q:
            return 200, {"artists": {"items": []}, "albums": {"items": [album_tap]}, "tracks": {"items": []}}
        return 200, {"artists": {"items": []}, "albums": {"items": [album_main]},
                     "tracks": {"items": album_songs[ALBUM][:1]}}
    for aid, album in albums.items():
        if path == f"/v1/albums/{aid}":
            return 200, album
        if path == f"/v1/albums/{aid}/tracks":
            songs = album_songs[aid]
            return 200, {"items": songs, "totalNumberOfItems": len(songs)}
    for tid, song in by_id.items():
        if path == f"/v1/tracks/{tid}":
            return 200, song
        if path == f"/v1/tracks/{tid}/playbackinfopostpaywall":
            with STATE_LOCK:
                PLAYBACKINFO_STARTED[tid] = time.time()
            if tid == 1003:
                time.sleep(1.2)
            elif tid in (TRACK_IDLE[0], TRACK_SWITCH[0], TRACK_TAP[0]):
                log(f"stand-in TIDAL: delaying playbackinfo for slow-loading track {tid} ({SLOW_LOAD_DELAY:.1f} s)")
                time.sleep(SLOW_LOAD_DELAY)
            manifest = {"mimeType": "audio/flac", "codecs": "flac", "encryptionType": "NONE",
                        "urls": [f"{base}/media/tone-{tid}.flac"]}
            return 200, {"trackId": tid, "assetPresentation": "FULL", "audioQuality": "LOSSLESS",
                         "manifestMimeType": "application/vnd.tidal.bts", "bitDepth": 16, "sampleRate": 44100,
                         "manifest": base64.b64encode(json.dumps(manifest).encode()).decode()}
    return None


def serve(tracks_audio):
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            u = urlsplit(self.path)
            m = re.fullmatch(r"/media/(?:tone|jamendo)-(\d+)\.flac", u.path)
            if m and int(m.group(1)) in tracks_audio:
                tid = int(m.group(1))
                data = tracks_audio[tid]
                self.send_response(200)
                self.send_header("Content-Type", "audio/flac")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if tid == 1003:
                    # Slow stream (>3 s) so phone mode switches from whole-file wait to live streaming
                    step = max(1, len(data) // 12)
                    for i in range(0, len(data), step):
                        self.wfile.write(data[i:i + step])
                        self.wfile.flush()
                        time.sleep(0.45)
                else:
                    self.wfile.write(data)
                self.wfile.flush()
                with STATE_LOCK:
                    MEDIA_FINISHED[tid] = time.time()
                return
            r = free_answers(u.path, parse_qs(u.query))
            if u.path == PODCAST_FEED:
                rss = (
                    f'<?xml version="1.0" encoding="UTF-8"?>'
                    f'<rss version="2.0"><channel>'
                    f'<title>Fixture Podcast Show</title>'
                    f'<item><guid>{PODCAST_EP_ID}</guid><title>Fixture Podcast Episode</title>'
                    f'<enclosure url="{f"http://127.0.0.1:{PORT}"}/media/tone-{TRACK}.flac" type="audio/flac"/>'
                    f'</item></channel></rss>'
                ).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/rss+xml")
                self.send_header("Content-Length", str(len(rss)))
                self.end_headers()
                self.wfile.write(rss)
                return
            if r is None:
                r = answers(u.path, parse_qs(u.query), self.headers.get("Authorization", ""))
            status, body = r if r else (404, {"userMessage": "not found"})
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


# ---- the emulator --------------------------------------------------------------------------------

def adb(*args, check=True):
    r = subprocess.run(["adb", *args], capture_output=True, text=True, timeout=120)
    if check and r.returncode != 0:
        raise RuntimeError(f"adb {' '.join(args)}: {r.stderr.strip() or r.stdout.strip()}")
    return r.stdout


class AppNotResponding(Exception):
    """The app's own "isn't responding" dialog is on the screen: a failure at once, never waited out."""


def until(what, fn, timeout=60, every=1.0):
    end = time.time() + timeout
    last = None
    while True:
        try:
            v = fn()
            if v:
                return v
            last = None
        except AppNotResponding:
            raise
        except Exception as e:  # noqa: BLE001 (retried until the deadline)
            last = e
        if time.time() > end:
            raise RuntimeError(f"timed out waiting for {what}" + (f" (last error: {last})" if last else ""))
        time.sleep(every)


def logcat():
    p = out / "logcat.txt"
    return p.read_text(errors="replace") if p.exists() else ""


PROMPT = re.compile(r'text="(Don.t allow|Deny)"', re.I)


def permission_window(displays):
    """Whether Android's permission dialog has the focus in `dumpsys window displays`. A dump can
    still hold the dialog after the tap that closed it. Its "Don't allow" lies over Home's
    "Shuffle my music": repeated taps started a song each time instead of waiting for the search
    box (run 53268598335)."""
    return bool(re.search(r"\bmCurrentFocus=Window\{[^\n}]*\bpermissioncontroller/", displays))


def not_responding(nodes):
    """An "isn't responding" dialog in a dump: None when there is none; ("app", title, None) when it
    is the app's own; ("system", title, the button to tap or None) for another app's: Close app for
    the launcher, Wait for any other. The dump holds only the dialog, so every wait behind it times
    out (run 46903278279, twice), and for the launcher waiting does not help: see not_responding in
    android-endpoint.py."""
    anr = next((n for n in nodes if re.search(r'text="[^"]*isn\S{0,6}t responding', n)), None)
    if not anr:
        return None
    title = html.unescape(re.search(r'text="([^"]*)"', anr).group(1))
    if re.search(r"odeion|pubky", title, re.I):
        return ("app", title, None)
    wait = next((n for n in nodes if re.search(r'resource-id="android:id/aerr_wait"|text="Wait"', n)), None)
    close = next((n for n in nodes if re.search(r'resource-id="android:id/aerr_close"|text="Close app"', n)), None)
    return ("system", title, (close if re.search(r"\blauncher", title, re.I) else None) or wait)


SEARCH_BOUNDS = (45, 42, 257, 65)
NO_IDLE_UNTIL = 0.0


def png_pixels(png):
    """Decode an 8-bit RGB/RGBA PNG byte string into `(w, h, px)` rows of `(r, g, b)` tuples."""
    if not png.startswith(b"\x89PNG\r\n\x1a\n"):
        return None
    pos = 8
    w = h = ct = 0
    idat = bytearray()
    while pos < len(png):
        ln, kind = struct.unpack(">I4s", png[pos:pos + 8])
        data = png[pos + 8:pos + 8 + ln]
        pos += 12 + ln
        if kind == b"IHDR":
            w, h, bd, ct = struct.unpack(">IIBB", data[:10])
            if bd != 8 or ct not in (2, 6):
                return None
        elif kind == b"IDAT":
            idat.extend(data)
    if not w or not h or not idat:
        return None
    dec = zlib.decompress(bytes(idat))
    bpp = 4 if ct == 6 else 3
    stride = w * bpp
    px = []
    idx = 0
    prev = bytearray(stride)
    for _ in range(h):
        ft = dec[idx]
        idx += 1
        row = bytearray(dec[idx:idx + stride])
        idx += stride
        if ft == 1:
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xff
        elif ft == 2:
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 0xff
        elif ft == 3:
            for i in range(stride):
                row[i] = (row[i] + ((row[i - bpp] if i >= bpp else 0) + prev[i]) // 2) & 0xff
        elif ft == 4:
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                row[i] = (row[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 0xff
        prev = row
        px.append([(row[i], row[i + 1], row[i + 2]) for i in range(0, stride, bpp)])
    return w, h, px


def purple_play_pill(w, h, px):
    """Find the bright purple album Play button pill in content area (`(x1, y1, x2, y2)` or `None`)."""
    pill_rows = []
    for y in range(min(h, 90), max(min(h, 90), h - 130)):
        xs = [
            x for x in range(w // 2)
            if px[y][x][2] > 180 and px[y][x][0] > 110 and px[y][x][2] - px[y][x][1] > 40
        ]
        if len(xs) >= 40:
            pill_rows.append((y, min(xs), max(xs)))
    if len(pill_rows) < 15:
        return None
    return (
        min(r[1] for r in pill_rows),
        pill_rows[0][0],
        max(r[2] for r in pill_rows),
        pill_rows[-1][0],
    )


def ocr_nodes(png=None):
    """Synthesize `<node ...>` entries via `tesseract` + Play pill detection when `uiautomator` cannot idle."""
    if png is None:
        r = subprocess.run(["adb", "exec-out", "screencap", "-p"], capture_output=True, timeout=60)
        png = r.stdout
    if not png or not png.startswith(b"\x89PNG\r\n\x1a\n"):
        return []
    tsv = subprocess.run(
        ["tesseract", "-", "stdout", "--psm", "11", "tsv"],
        input=png, capture_output=True, timeout=30, check=True,
    ).stdout.decode("utf-8", errors="replace")
    groups = {}
    order = []
    for row in csv.DictReader(io.StringIO(tsv), delimiter="\t", quoting=csv.QUOTE_NONE):
        if row.get("level") != "5":
            continue
        t = (row.get("text") or "").strip()
        if not t:
            continue
        key = (row["block_num"], row["par_num"], row["line_num"])
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(row)
    lines = []
    for key in order:
        ws = groups[key]
        txt = " ".join(w["text"].strip() for w in ws)
        x1 = min(int(w["left"]) for w in ws)
        y1 = min(int(w["top"]) for w in ws)
        x2 = max(int(w["left"]) + int(w["width"]) for w in ws)
        y2 = max(int(w["top"]) + int(w["height"]) for w in ws)
        lines.append((txt, x1, y1, x2, y2))

    nodes = []
    sx1, sy1, sx2, sy2 = SEARCH_BOUNDS
    search_hits = []
    for idx, (txt, x1, y1, x2, y2) in enumerate(lines):
        esc = html.escape(txt, quote=True)
        nodes.append(f'<node text="{esc}" resource-id="" package="ocr" bounds="[{x1},{y1}][{x2},{y2}]" />')
        if y1 >= sy1 - 15 and y2 <= sy2 + 15 and x1 < sx2 and x2 > sx1 - 25:
            cleaned = re.sub(r"^[QO©@]\s+", "", txt).strip()
            search_hits.append(cleaned)
        if idx + 1 < len(lines):
            ntxt, nx1, ny1, nx2, ny2 = lines[idx + 1]
            if 0 <= ny1 - y2 < 28 and nx1 < x2 and x1 < nx2:
                joined = html.escape(f"{txt} {ntxt}", quote=True)
                nodes.append(
                    f'<node text="{joined}" resource-id="" package="ocr" '
                    f'bounds="[{min(x1, nx1)},{y1}][{max(x2, nx2)},{ny2}]" />'
                )
    search_val = html.escape(" ".join(search_hits), quote=True)
    nodes.append(
        f'<node text="{search_val}" resource-id="search" class="android.widget.EditText" '
        f'package="ocr" bounds="[{sx1},{sy1}][{sx2},{sy2}]" />'
    )
    decoded = png_pixels(png)
    if decoded:
        w, h, px = decoded
        pill = purple_play_pill(w, h, px)
        if pill:
            px1, py1, px2, py2 = pill
            nodes.append(
                f'<node text="Play" resource-id="iplay" package="ocr" '
                f'bounds="[{px1},{py1}][{px2},{py2}]" />'
            )
        if any(y2 >= h - 130 for _, _, _, _, y2 in lines):
            nodes.append(
                f'<node text="Now playing" resource-id="np" package="ocr" '
                f'bounds="[0,{max(0, h - 121)}][134,{max(1, h - 56)}]" />'
            )
    return nodes


def ui_nodes(evidence=False):
    """The screen's nodes; Android 13+'s notification prompt is refused, and another app's
    "isn't responding" dialog is answered (see not_responding). The app's own such dialog raises
    AppNotResponding, except with `evidence` (the screen as it is, for a failure's artifact)."""
    global SEARCH_BOUNDS, NO_IDLE_UNTIL
    for _ in range(4):
        if not evidence and time.time() < NO_IDLE_UNTIL and shutil.which("tesseract"):
            nodes = ocr_nodes()
        else:
            adb("shell", "rm", "-f", "/sdcard/ui.xml", check=False)
            dump_said = adb("shell", "uiautomator", "dump", "/sdcard/ui.xml", check=False)
            xml = "" if "ERROR:" in dump_said else adb("exec-out", "cat", "/sdcard/ui.xml", check=False)
            nodes = re.findall(r"<node [^>]*>", xml)
            if not nodes and not evidence and shutil.which("tesseract"):
                log("uiautomator could not get idle state; using screenshot OCR while playing")
                NO_IDLE_UNTIL = time.time() + 10
                nodes = ocr_nodes()
        for n in nodes:
            if 'resource-id="search"' in n:
                b = bounds_of(n)
                if b and b[2] > b[0] and b[3] > b[1]:
                    SEARCH_BOUNDS = b
                break
        stuck = not_responding(nodes)
        if stuck and stuck[0] == "app":
            if evidence:
                return nodes
            raise AppNotResponding(f"the app itself is not responding ({stuck[1]!r})")
        if stuck and stuck[2]:
            adb("shell", "input", "tap", *map(str, center(stuck[2])))
            said = re.search(r'\stext="([^"]*)"', stuck[2])
            log(f"a system app was not responding ({stuck[1]!r}): tapped {said.group(1) if said else 'its button'}")
            time.sleep(2)
            continue
        prompt = next((n for n in nodes if PROMPT.search(n)), None)
        if not prompt:
            return nodes
        if not permission_window(adb("shell", "dumpsys", "window", "displays")):
            log("the notification prompt in the dump is not on the screen: not tapped")
            time.sleep(1)
            continue
        adb("shell", "input", "tap", *map(str, center(prompt)))
        log("notifications refused")
        time.sleep(1)
    return nodes


def bounds_of(node):
    m = re.search(r'bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"', node)
    return tuple(map(int, m.groups())) if m else None


def center(node):
    x1, y1, x2, y2 = bounds_of(node)
    return (x1 + x2) // 2, (y1 + y2) // 2


def recents_card(nodes):
    """Odeion's task card bounds in Recents Overview, preferring `:id/task` / `:id/snapshot`."""
    matches = []
    for n in nodes:
        if f'package="{PKG}"' in n:
            continue
        vals = [html.unescape(v) for v in re.findall(r'\s(?:content-desc|text)="([^"]*)"', n)]
        if not any(v == "Odeion" or v.startswith("Odeion,") for v in vals):
            continue
        b = bounds_of(n)
        if not b or b[2] <= b[0] or b[3] <= b[1]:
            continue
        priority = 0 if (":id/task" in n or ":id/snapshot" in n) else 1
        matches.append((priority, b))
    return min(matches, key=lambda item: item[0])[1] if matches else None


def dismiss_from_recents(w, h):
    """Dismiss the app from Recents Overview via card bounds, falling back to Clear all or center swipe."""
    global NO_IDLE_UNTIL
    NO_IDLE_UNTIL = 0.0
    def clear_all_node(nodes):
        return next((n for n in nodes if ":id/clear_all" in n or labelled("Clear all")(n)), None)

    def swipe_target(nodes, start_ratio, top_y, duration_ms):
        card = recents_card(nodes)
        if card:
            x1, y1, x2, y2 = card
            cx = (x1 + x2) // 2
            y0 = y1 + ((y2 - y1) * start_ratio) // 6
            yt = top_y(y1)
        else:
            cx = w // 2
            y0 = (h * start_ratio) // 6
            yt = h // 6 if duration_ms == 200 else 0
        adb("shell", "input", "swipe", str(cx), str(y0), str(cx), str(yt), str(duration_ms))

    swipe_target(ui_nodes(), 4, lambda y1: max(0, y1 - 80), 200)
    time.sleep(4)
    fg_after = service_foreground()
    log(f"BG-C after swipe: fg={fg_after}, players={players()}")
    if fg_after:
        nodes = ui_nodes()
        if recents_card(nodes):
            swipe_target(nodes, 3, lambda _: 0, 150)
        elif (btn := clear_all_node(nodes)):
            adb("shell", "input", "tap", *map(str, center(btn)))
        else:
            swipe_target(nodes, 3, lambda _: 0, 150)
        time.sleep(3)
        fg_after = service_foreground()
        log(f"BG-C after second attempt: fg={fg_after}, players={players()}")
    if fg_after and (btn := clear_all_node(ui_nodes())):
        adb("shell", "input", "tap", *map(str, center(btn)))
        time.sleep(3)
        fg_after = service_foreground()
        log(f"BG-C after Clear all: fg={fg_after}, players={players()}")
    return fg_after


def find(pred):
    return next((n for n in ui_nodes() if pred(n)), None)


def labelled(text):
    """A node whose text or name is `text` or starts with it (a row says its title first)."""
    def pred(n):
        return any(v == text or v.startswith(text + " ") or v.startswith(text + ",")
                   for v in map(html.unescape, re.findall(r'\s(?:content-desc|text)="([^"]*)"', n)))
    return pred


def row_named(title):
    """An album song row whose accessibility label includes its track number (`1 Play <title> ...`)."""
    def pred(n):
        if "EditText" in n:
            return False
        return any(
            title in v
            and not v.startswith("Now playing:")
            and not v.startswith("Starting")
            and not v.startswith("More for ")
            for v in map(html.unescape, re.findall(r'\s(?:content-desc|text)="([^"]*)"', n))
        )
    return pred


# (by row, not by first word: see self_test)
JAMENDO_ROW = row_named(JAMENDO_TITLE)


def keyboard_shown():
    out = adb("shell", "dumpsys", "input_method")
    return "mInputShown=true" in out or "mIsInputViewShown=true" in out


def mini_player_top(nodes):
    """The top of the mini player fixed over the page's bottom (its "Now playing" button, or its
    "Nothing playing" line when the button's text is read out instead), or None when it is not there."""
    mini = re.compile(r"(?:Now|Nothing) playing\b")  # also "Now playing: <song>" once one plays
    tops = [int(re.search(r'bounds="\[\d+,(\d+)\]', n).group(1)) for n in nodes
            if any(mini.match(html.unescape(v)) for v in re.findall(r'\s(?:content-desc|text)="([^"]*)"', n))
            and center(n) != (0, 0)]
    return min(tops) if tops else None


def into_view(pred, what, tries=8):
    """Scrolls the page up until the node `pred` finds has bounds and its middle is above the mini
    player (a row under it has bounds, but a tap there opens Now playing)."""
    for _ in range(tries):
        nodes = until(what, lambda: (lambda ns: ns if any(pred(n) for n in ns) else None)(ui_nodes()), timeout=60)
        x, y = center(next(n for n in nodes if pred(n)))
        top = mini_player_top(nodes)
        if (x, y) != (0, 0) and (top is None or y < top - 12):
            return
        if (x, y) != (0, 0):
            log(f"{what} is at {x},{y}, under the mini player (from y {top}): scrolling on")
        adb("shell", "input", "swipe", "160", "420", "160", "220", "400")
        time.sleep(1)


def type_into(pred, what, text):
    """Clears `pred` and types `text`, verifying the WebView input holds it before submitting."""
    for attempt in range(3):
        node = tap(pred, what)
        time.sleep(1.0)
        if not keyboard_shown():
            x, y = center(node)
            adb("shell", "input", "tap", str(x), str(y))
            time.sleep(1.0)
        adb("shell", "input", "keyevent", "KEYCODE_MOVE_END", *["KEYCODE_DEL"] * 24)
        time.sleep(0.4)
        adb("shell", "input", "text", text)
        last = None

        def has_text():
            nonlocal last
            last = find(pred)
            if not last:
                return False
            if f'text="{text}"' in last:
                return True
            if 'package="ocr"' in last:
                m = re.search(r' text="([^"]*)"', last)
                if m:
                    words = re.sub(r"[^a-z0-9]+", " ", html.unescape(m.group(1)).lower()).split()
                    want = text.lower().split()
                    return bool(want) and all(w in words for w in want)
            return False

        try:
            until(f"{what} to hold {text!r}", has_text, timeout=25, every=1.0)
            return
        except RuntimeError:
            held = re.search(r' text="([^"]*)"', last or "")
            log(f"{what} holds {held.group(1) if held else None!r}, not {text!r} (attempt {attempt + 1}): typing again")
    raise RuntimeError(f"{what} never held {text!r} after three tries")


def search_for(term):
    search = lambda n: 'resource-id="search"' in n or "EditText" in n
    type_into(search, "the search box", term)
    adb("shell", "input", "keyevent", "66")
    time.sleep(1)
    if keyboard_shown():
        adb("shell", "input", "keyevent", "4")
        time.sleep(1)


def tap(pred, what, timeout=90):
    def steady():
        a = find(pred)
        if not a:
            return None
        time.sleep(1)
        b = find(pred)
        return b if b and center(a) == center(b) and center(b) != (0, 0) else None
    node = until(what, steady, timeout=timeout)
    x, y = center(node)
    adb("shell", "input", "tap", str(x), str(y))
    log(f"tapped {what} at {x},{y}")
    return node


def shot(name):
    try:
        png = subprocess.run(["adb", "exec-out", "screencap", "-p"], capture_output=True, timeout=60).stdout
        (out / f"{name}.png").write_bytes(png)
    except Exception as e:  # noqa: BLE001
        log(f"no screenshot {name}: {e}")


def dump(name, *args):
    text = adb("shell", "dumpsys", *args, check=False)
    (out / f"{name}.txt").write_text(text)
    return text


def service_foreground():
    text = dump("services", "activity", "services", PKG)
    return "PlayerService" in text and "isForeground=true" in text


def frozen():
    text = dump("processes", "activity", "processes", PKG)
    m = re.search(r"(mFrozen|isFrozen|frozen)=?\s*:?\s*(true|false)", text)
    return m.group(2) if m else "unknown"


def players():
    text = dump("audio", "audio")
    uid = adb("shell", "cmd", "package", "list", "packages", "-U", PKG, check=False)
    m = re.search(r"uid:(\d+)", uid)
    want = m.group(1) if m else None
    found = []
    for line in text.splitlines():
        if "AudioPlaybackConfiguration" in line or "PlayerBase" in line or "state:" in line:
            if want and f"u/pid:{want}" not in line and f"uid:{want}" not in line and want not in line:
                continue
            st = re.search(r"state:\s*(\w+)", line)
            ty = re.search(r"type:\s*([\w ]+?)\s", line)
            if st:
                found.append((ty.group(1).strip() if ty else "?", st.group(1)))
    return found


def screen(on):
    adb("shell", "input", "keyevent", "KEYCODE_WAKEUP" if on else "KEYCODE_SLEEP")
    time.sleep(2)


def stamp(t):
    day, _, frac = t.partition(".")
    return time.mktime(time.strptime("2000-" + day, "%Y-%m-%d %H:%M:%S")) + float("0." + (frac or "0"))


def device_now():
    try:
        return stamp(adb("shell", "date", "+%m-%d_%H:%M:%S", check=False).strip().replace("_", " "))
    except ValueError:
        return None


NATIVE = re.compile(r"the app's own player: (\w+) (\S*)(.*)")
NATIVE_TIMED = re.compile(r"^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+).*the app's own player: (\w+) (\S*)(.*)", re.M)
NATIVE_AT = re.compile(r"^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+).*the app's own player at position_ms=(\d+)", re.M)


def player_points(t_start, t_end, text=None, lookback=6.0):
    if t_start is None or t_end is None:
        return []
    src = logcat() if text is None else text
    pts = sorted({(stamp(m.group(1)), int(m.group(2))) for m in NATIVE_AT.finditer(src)})
    return [p for p in pts if t_start - lookback <= p[0] <= t_end + 1]


def player_played(t_start, t_end, text=None, lookback=6.0):
    pts = player_points(t_start, t_end, text=text, lookback=lookback)
    if not pts:
        return None
    played = 0.0
    for (_, a), (_, b) in zip(pts, pts[1:]):
        played += (b - a if b >= a else b) / 1000
    if pts[-1][0] < t_end - 9:
        played = min(played, max(0.0, pts[-1][0] - t_start))
    return played


def max_play_gap(t_start, t_end, text=None, lookback=6.0):
    pts = player_points(t_start, t_end, text=text, lookback=lookback)
    if not pts:
        return None
    gaps = [b[0] - a[0] for a, b in zip(pts, pts[1:])]
    gaps.append(t_end - pts[-1][0])
    return max(gaps)


def paused_or_stopped_lines(text):
    return [mm.group(0).strip() for mm in NATIVE_TIMED.finditer(text) if mm.group(2) in ("paused", "stopped")]


def native_pace(after=0):
    pts = []
    for m in NATIVE_AT.finditer(logcat()[after:]):
        stamp_s, ms = m.group(1), int(m.group(2))
        t = stamp(stamp_s)
        pts.append((t, ms))
    if len(pts) < 3 or pts[-1][0] - pts[0][0] < 9:
        return None
    return (pts[-1][1] - pts[0][1]) / 1000 / (pts[-1][0] - pts[0][0])


def fetched_stamp(tid, text):
    m = re.search(rf"^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+).*TIDAL full track fetched track={tid}\b", text, re.M)
    return stamp(m.group(1)) if m else None


def open_album(album_title, track_title):
    """Wait for an album page to open and reveal `track_title` (scrolling past the top banner and the
    album's tags if needed: on a small screen Play and the songs start below the first screenful, and
    a screenshot shows only that). The line over the title tells the page from the search results."""
    def opened():
        nodes = ui_nodes()
        if any(row_named(track_title)(n) for n in nodes):
            return True
        return any(labelled(album_title)(n) for n in nodes) and any(
            'resource-id="iplay"' in n or re.search(r'\s(?:content-desc|text)="album on ', n, re.I) for n in nodes)

    until(f"{track_title} or the page of {album_title}", opened, timeout=60)
    for _ in range(4):
        if find(row_named(track_title)):
            return
        adb("shell", "input", "swipe", "160", "420", "160", "260", "400")
        time.sleep(1.0)
    until(f"{track_title} on {album_title}", lambda: find(row_named(track_title)), timeout=60)


def run_slow_load_bg(label, tid, track_title, album_title, search_term, expect_playing_before, shot_name):
    with STATE_LOCK:
        already_started = tid in PLAYBACKINFO_STARTED or tid in MEDIA_FINISHED
    if already_started or f"TIDAL full track fetched track={tid}" in logcat():
        raise RuntimeError(f"case not tested: {label} track {tid} was fetched ahead before tapping")
    if expect_playing_before:
        if not service_foreground():
            raise RuntimeError(f"case not tested: {label} service not foreground before navigation")
        if not any(st == "started" for _, st in players()):
            raise RuntimeError(f"case not tested: {label} nothing playing before navigation: {players()}")
    else:
        assert not any(st == "started" for _, st in players()), f"{label} precondition: audio already playing: {players()}"
        assert not any(m.group(1) == "playing" for m in NATIVE.finditer(logcat())), f"{label} precondition: player already played"

    search_for(search_term)
    into_view(labelled(album_title), f"{album_title} in search results")
    tap(labelled(album_title), album_title)
    open_album(album_title, track_title)
    into_view(labelled("Play"), f"Play on {album_title}")
    if expect_playing_before:
        last_states = [m.group(1) for m in NATIVE.finditer(logcat())]
        if not service_foreground() or not any(st == "started" for _, st in players()) or not last_states or last_states[-1] != "playing":
            raise RuntimeError(
                f"case not tested: {label} player not actively playing right before tap "
                f"(fg={service_foreground()}, players={players()}, last={last_states[-3:]})"
            )
    mark_b = len(logcat())
    tap(labelled("Play"), f"Play on {album_title}")
    until(f"track {tid} load started in stand-in TIDAL", lambda: tid in PLAYBACKINFO_STARTED, timeout=20, every=0.2)
    with STATE_LOCK:
        finished_before = tid in MEDIA_FINISHED
    if finished_before or f"TIDAL full track fetched track={tid}" in logcat()[mark_b:]:
        raise RuntimeError(f"case not tested: {label} track {tid} fetch had already finished before HOME")
    adb("shell", "input", "keyevent", "3")
    t_home_wall = time.time()
    d0_b = device_now()
    assert d0_b is not None, f"{label}: could not read device clock at HOME"
    if not service_foreground():
        raise RuntimeError(f"case not tested: {label} PlayerService was not foreground at HOME")
    at_home_bad = paused_or_stopped_lines(logcat()[mark_b:])
    if at_home_bad:
        raise AssertionError(f"{label}: player emitted paused/stopped before HOME: {at_home_bad}")
    if expect_playing_before and not any(st == "started" for _, st in players()):
        # During a tap switch, #1307 cancels the old stream right away so AudioTrack may stop
        # while the engine enters `opening` (STATE_BUFFERING). Assert we actually stayed active.
        at_home_states = [m.group(1) for m in NATIVE.finditer(logcat()[mark_b:])]
        if not any(s in ("opening", "playing") for s in at_home_states):
            raise RuntimeError(f"case not tested: {label} not active at HOME")
    with STATE_LOCK:
        finished_at_home = tid in MEDIA_FINISHED
    if finished_at_home or f"TIDAL full track fetched track={tid}" in logcat()[mark_b:]:
        raise RuntimeError(f"case not tested: {label} track {tid} fetch had already finished when HOME was pressed")
    screen(False)
    time.sleep(16)
    log(f"{label} halfway: fg={service_foreground()}, frozen={frozen()}, players={players()}")
    time.sleep(18)
    d1_b = device_now()
    assert d1_b is not None, f"{label}: could not read device clock before return"
    fg_before_return = service_foreground()
    log(f"{label} before return: fg={fg_before_return}, players={players()}")
    assert fg_before_return, f"{label}: PlayerService stopped in background before return"
    mark_return = len(logcat())
    screen(True)
    adb("shell", "wm", "dismiss-keyguard", check=False)
    adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
    time.sleep(1)

    b_log = logcat()[mark_b:mark_return]
    bad_lines = paused_or_stopped_lines(b_log)
    assert not bad_lines, f"{label}: player emitted paused/stopped in background: {bad_lines}"
    with STATE_LOCK:
        fin_wall = MEDIA_FINISHED.get(tid)
    if fin_wall is None or fin_wall <= t_home_wall:
        raise RuntimeError(f"case not tested: {label} track {tid} fetch did not finish after HOME (fin={fin_wall}, home={t_home_wall})")
    fetched_ts = fetched_stamp(tid, b_log)
    if fetched_ts is None:
        raise RuntimeError(f"{label}: track {tid} did not log 'TIDAL full track fetched' after HOME")
    if d0_b is not None and fetched_ts < d0_b - 1:
        raise RuntimeError(f"case not tested: {label} track {tid} fetch timestamp {fetched_ts} preceded HOME {d0_b}")

    stream_pat = re.compile(rf"/tidal/stream/{tid}(?:,|$)")
    b_playing = [mm for mm in NATIVE_TIMED.finditer(b_log) if mm.group(2) == "playing" and stream_pat.search(mm.group(3))]
    assert b_playing, f"{label}: track {tid} did not start playing after HOME while still loading"
    t_started_b = stamp(b_playing[0].group(1))
    after_start_log = b_log[b_playing[0].start():]
    expected_b = d1_b - t_started_b
    played_b = player_played(t_started_b, d1_b, text=after_start_log, lookback=0.5)
    gap_b = max_play_gap(t_started_b, d1_b, text=after_start_log, lookback=0.5)
    log(f"{label} back: track {tid} started_after_home={t_started_b - d0_b:.1f}s, fetched_after_home={fin_wall - t_home_wall:.1f}s, played={played_b}/{expected_b:.1f}s, max_gap={gap_b}")
    assert expected_b >= 15.0, f"case not tested: {label} expected playback window too short ({expected_b:.1f}s)"
    assert played_b is not None and played_b >= expected_b - 7.0 and gap_b is not None and gap_b <= 9.0, (
        f"{label}: track {tid} did not keep playing ({played_b} of {expected_b:.1f}s, max_gap={gap_b})"
    )
    shot(shot_name)


def jamendo_playing_match(mark_jam):
    return next((m for m in NATIVE.finditer(logcat()[mark_jam:])
                 if m.group(1) == "playing"
                 and m.group(2).startswith(f"/v1/sources/jamendo/stream/{JAMENDO_TRACK}")
                 and "path " in m.group(3)), None)


def wait_jamendo_play(mark_jam, timeout=60):
    """Wait for Jamendo stream playback; on API 30 WebView 83 where tapping the row link opens
    the Jamendo item page instead of row-playing, scroll `#iplay` into view and tap Play once."""
    iplay = lambda n: 'resource-id="iplay"' in n
    tapped = False
    def poll():
        nonlocal tapped
        if (jm := jamendo_playing_match(mark_jam)):
            return jm
        if not tapped and find(iplay):
            tapped = True
            into_view(iplay, "Play on Jamendo item page")
            tap(iplay, "Play on Jamendo item page")
            return jamendo_playing_match(mark_jam)
        return None
    return until("the app's own player playing the Jamendo song", poll, timeout=timeout)


def run():
    all_tracks = [*TRACKS, TRACK_IDLE, TRACK_SWITCH, TRACK_STEADY, TRACK_TAP, (JAMENDO_TRACK, JAMENDO_TITLE, JAMENDO_SECS)]
    tracks_audio = {tid: flac(seconds=secs, freq=330 + i * 110) for i, (tid, _, secs) in enumerate(all_tracks)}
    (out / "tone.flac").write_bytes(tracks_audio[TRACK])
    srv = serve(tracks_audio)
    sdk = int(adb("shell", "getprop", "ro.build.version.sdk").strip() or 0)
    log(f"Android API {sdk}; stand-in TIDAL on {PORT}, {len(tracks_audio[TRACK])} bytes for track 1001")
    log(adb("install", "-r", *([] if sdk >= 33 else ["-g"]), apk).strip())
    adb("reverse", f"tcp:{PORT}", f"tcp:{PORT}")
    adb("logcat", "-c")
    lc = subprocess.Popen(["adb", "logcat", "-v", "time", "pubky-music:V", "AndroidRuntime:E", "ActivityManager:I", "*:S"],
                          stdout=open(out / "logcat.txt", "w"), stderr=subprocess.STDOUT)
    try:
        adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
        # Phone mode opens by itself: its search page, never the connect form
        until("phone mode started", lambda: "phone mode: started" in logcat(), timeout=90)
        # The search page's one text field (its id and hint differ between WebViews)
        search = lambda n: 'resource-id="search"' in n or "EditText" in n
        until("the phone page's search box", lambda: find(search), timeout=120)
        assert not find(labelled("Connect to a node by address")), "the connect page shows instead of phone mode"
        shot("1-phone-mode")

        # Background scenario B0: Tap slow-loading (>10 s) song while nothing plays yet, press HOME before it loads
        log("BG-B0: tapping Slow Idle Song (>10 s load) while nothing plays yet, leaving app before load finishes")
        run_slow_load_bg("BG-B0", TRACK_IDLE[0], TRACK_IDLE[1], "Slow Idle Album", "Idle", False, "2-after-bg-b0")

        # Open album "Phone Fixture" and tap Play to queue tracks 1001..1005 in order
        search_for("Fixture")
        into_view(labelled("Phone Fixture"), "the album “Phone Fixture” in the results")
        tap(labelled("Phone Fixture"), "the album “Phone Fixture”")
        until("Phone Fixture album page", lambda: find(row_named("Second Fixture Song")), timeout=60)
        shot("3-album")
        mark = len(logcat())
        into_view(labelled("Play"), "the album's Play")
        tap(labelled("Play"), "the album's Play")

        def started():
            return next((m for m in NATIVE.finditer(logcat()[mark:])
                         if m.group(1) == "playing"
                         and m.group(2).startswith(f"/v1/sources/tidal/stream/{TRACK}")
                         and "path " in m.group(3)), None)
        m = until("the app's own player playing the TIDAL song", started, timeout=90)
        log(f"the app's own player: {m.group(0).strip()}")
        assert m.group(2).startswith(f"/v1/sources/tidal/stream/{TRACK}"), f"it plays the phone's TIDAL stream: {m.group(2)}"
        assert "path " in m.group(3), f"it says the path: {m.group(3)}"
        assert "phone mode: TIDAL full track fetched" in logcat(), "the full track came through the phone's backend"
        rate = until("the app's own player's pace", lambda: native_pace(mark), timeout=60, every=5)
        log(f"phone mode plays at {rate:.2f}x real time")
        assert 0.8 < rate < 1.2, f"phone mode: {rate:.2f}x"
        shot("4-playing")

        # Background scenario A: HOME + screen off across multiple song changes & slow stream (1001 -> 1002 -> 1003 -> 1004)
        log("BG-A: leaving app (HOME + screen off) for 38 s across track changes & slow stream")
        assert service_foreground(), "PlayerService must be foreground while playing"
        mark_a_home = len(logcat())
        d0 = device_now()
        adb("shell", "input", "keyevent", "3")
        screen(False)
        time.sleep(19)
        log(f"BG-A halfway: fg={service_foreground()}, frozen={frozen()}, players={players()}")
        assert service_foreground(), "PlayerService stopped while screen off"
        time.sleep(19)
        d1 = device_now()
        assert service_foreground(), "BG-A: PlayerService stopped before return"
        mark_a_return = len(logcat())
        screen(True)
        adb("shell", "wm", "dismiss-keyguard", check=False)
        adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
        time.sleep(1)
        bad_a = paused_or_stopped_lines(logcat()[mark_a_home:mark_a_return])
        assert not bad_a, f"BG-A: player emitted paused/stopped in background: {bad_a}"
        played = player_played(d0, d1)
        gap = max_play_gap(d0, d1)
        pwall = (d1 - d0) if d0 is not None and d1 is not None else 0.0
        log(f"BG-A back: player log {'none' if played is None else f'{played:.0f}'} of {pwall:.0f} s (max_gap={gap})")
        assert played is not None and played >= pwall - 18 and gap is not None and gap <= 9.0, (
            f"BG-A stopped in background: played={played} of {pwall:.0f}s, max_gap={gap}"
        )
        recent_log = logcat()[mark:]
        recent_playing = [mm.group(2) for mm in NATIVE.finditer(recent_log) if mm.group(1) == "playing"]
        recent_fetched = re.findall(r"TIDAL full track fetched track=(\d+)", recent_log)
        nat_positions = [int(x) for x in re.findall(r"the app's own player at position_ms=(\d+)", recent_log)]
        pos_resets = sum(1 for a, b in zip(nat_positions, nat_positions[1:]) if b < a)
        log(f"BG-A played tracks: playing={recent_playing}, fetched={recent_fetched}, resets={pos_resets}")
        assert "1002" in recent_fetched and "1003" in recent_fetched and (
            pos_resets >= 2 or len({u.strip(",") for u in recent_playing}) >= 3
        ), (
            f"BG-A did not advance across song changes/slow stream while backgrounded: "
            f"playing={recent_playing}, fetched={recent_fetched}, resets={pos_resets}"
        )
        shot("5-after-bg-a")

        # Background scenario B (queue-advanced): While queue-advanced track plays, tap slow-loading (>10 s) song 2002
        log("BG-B: tapping Slow Switch Song (>10 s load) while queue-advanced song plays, leaving app before load finishes")
        run_slow_load_bg("BG-B", TRACK_SWITCH[0], TRACK_SWITCH[1], "Slow Switch Album", "Switch", True, "6-after-bg-b")

        # Background scenario B-tap (direct-tap cancel case, #1307 + #1320): Start Steady Tap Song 2004 by a direct tap,
        # confirm it plays, then tap slow-loading song 2003 and press HOME before 2003 finishes loading.
        log("BG-B-tap: starting Steady Tap Song by direct tap, then tapping Slow Tap Song and leaving app before load finishes")
        search_for("Steady")
        into_view(labelled("Steady Tap Album"), "Steady Tap Album in search results")
        tap(labelled("Steady Tap Album"), "Steady Tap Album")
        open_album("Steady Tap Album", TRACK_STEADY[1])
        mark_steady = len(logcat())
        into_view(labelled("Play"), "Play on Steady Tap Album")
        tap(labelled("Play"), "Play on Steady Tap Album")
        until(
            "Steady Tap Song playing",
            lambda: next((m for m in NATIVE.finditer(logcat()[mark_steady:])
                          if m.group(1) == "playing"
                          and m.group(2).startswith(f"/v1/sources/tidal/stream/{TRACK_STEADY[0]}")
                          and "path " in m.group(3)), None),
            timeout=60,
        )
        run_slow_load_bg("BG-B-tap", TRACK_TAP[0], TRACK_TAP[1], "Slow Tap Album", "Tap", True, "6b-after-bg-b-tap")

        # Free source (Jamendo) search + background playback via AppPlayer
        log("Free-source BG: searching Jamendo and confirming background playback")
        search_for("Jamendo")
        into_view(JAMENDO_ROW, f"{JAMENDO_TITLE} in search results")
        mark_jam = len(logcat())
        tap(JAMENDO_ROW, JAMENDO_TITLE)
        jm = wait_jamendo_play(mark_jam, timeout=60)
        log(f"the app's own player (Jamendo): {jm.group(0).strip()}")
        assert service_foreground(), "PlayerService must be foreground for Jamendo playback"
        adb("shell", "input", "keyevent", "3")
        screen(False)
        time.sleep(5)
        assert service_foreground(), "Jamendo PlayerService stopped while screen off"
        screen(True)
        adb("shell", "wm", "dismiss-keyguard", check=False)
        adb("shell", "am", "start", "-W", "-n", f"{PKG}/.MainActivity")
        shot("6c-jamendo-bg")

        # Background scenario C: Recents swipe -> onTaskRemoved stops phone mode PlayerService
        log("BG-C: swiping app from Recents (onTaskRemoved)")
        assert service_foreground(), "BG-C precondition: PlayerService should still be foreground"
        wm = adb("shell", "wm", "size", check=False)
        sz = re.search(r"(\d+)x(\d+)", wm)
        w, h = (int(sz.group(1)), int(sz.group(2))) if sz else (1080, 1920)
        adb("shell", "input", "keyevent", "KEYCODE_APP_SWITCH")
        time.sleep(1.5)
        fg_after = dismiss_from_recents(w, h)
        if fg_after and RECENTS_OPTIONAL and (
            any(f'package="{PKG}"' in n for n in ui_nodes(evidence=True))
            or re.search(rf"m(?:CurrentFocus|FocusedApp)=.*{re.escape(PKG)}", adb("shell", "dumpsys", "window", check=False))
        ):
            log("BG-C: Recents Overview unavailable on this test image (--recents-optional); skipping recents check")
        else:
            assert not fg_after, "BG-C: PlayerService remained foreground after recents swipe"

        asked = [p for p, _ in ASKED]
        log(f"the stand-in TIDAL was asked: {sorted(set(asked))}")
        assert f"/v1/tracks/{TRACK}/playbackinfopostpaywall" in asked, asked
        assert f"/v1/tracks/{TRACK_IDLE[0]}/playbackinfopostpaywall" in asked, asked
        assert f"/v1/tracks/{TRACK_SWITCH[0]}/playbackinfopostpaywall" in asked, asked
        assert f"/v1/tracks/{TRACK_STEADY[0]}/playbackinfopostpaywall" in asked, asked
        assert f"/v1/tracks/{TRACK_TAP[0]}/playbackinfopostpaywall" in asked, asked
        assert "/v1/search" in asked, asked
        assert all(a == f"Bearer {TOKEN}" for _, a in ASKED), "every TIDAL call carried the person's session"
        assert TOKEN not in logcat(), "the log carries no token"
        assert "token=" not in "".join(m.group(0) for m in NATIVE.finditer(logcat())), "player lines carry no key"
        log("PASS: phone mode played multi-track, slow stream, idle/playing slow loads on leave in background and stopped on recents")
    except Exception:
        # What the screen showed when it failed, for the artifact
        try:
            shot("failure")
            (out / "failure-ui.xml").write_text("\n".join(ui_nodes(evidence=True)))
        except Exception as e:  # noqa: BLE001
            log(f"no failure screen: {e}")
        raise
    finally:
        lc.terminate()
        srv.shutdown()
        subprocess.run(["adb", "logcat", "-d", "-v", "time"], stdout=open(out / "logcat-all.txt", "w"),
                       stderr=subprocess.STDOUT, check=False)


def self_test():
    # CRCs against FLAC's reference values ("123456789")
    assert crc8(b"123456789") == 0xF4, hex(crc8(b"123456789"))
    assert crc16(b"123456789") == 0xFEE8, hex(crc16(b"123456789"))
    assert utf8_number(0) == b"\x00" and utf8_number(0x7F) == b"\x7f"
    assert utf8_number(0x80) == "\u0080".encode() and utf8_number(0x7FF) == "\u07ff".encode()
    assert utf8_number(0x800) == "\u0800".encode()
    f = flac(seconds=1, block=4096)
    assert f[:4] == b"fLaC" and f[4] == 0x80 and int.from_bytes(f[5:8], "big") == 34
    si = f[8:42]
    rate = (si[10] << 12) | (si[11] << 4) | (si[12] >> 4)
    assert rate == 44100 and ((si[12] >> 1) & 7) + 1 == 2 and (((si[12] & 1) << 4) | (si[13] >> 4)) + 1 == 16
    total = ((si[13] & 0xF) << 32) | int.from_bytes(si[14:18], "big")
    assert total == 44100, total
    # 44100 = 10 full blocks + one of 3140: 11 frames, each starting with the sync code
    first = f[42:]
    assert first[:2] == b"\xff\xf8"
    assert len(f) == 42 + 10 * (4 + 1 + 1 + 2 * (1 + 2 * 4096) + 2) + (4 + 1 + 2 + 1 + 2 * (1 + 2 * 3140) + 2), len(f)
    # The stand-in: only the seeded session gets answers
    assert answers("/v1/search", {"query": ["Fixture"]}, "Bearer nope")[0] == 401
    status, body = answers(f"/v1/tracks/{TRACK}/playbackinfopostpaywall", {}, f"Bearer {TOKEN}")
    m = json.loads(base64.b64decode(body["manifest"]))
    assert status == 200 and m["encryptionType"] == "NONE" and m["urls"][0].endswith(f"/media/tone-{TRACK}.flac")
    status, album_tracks = answers(f"/v1/albums/{ALBUM}/tracks", {}, f"Bearer {TOKEN}")
    assert status == 200 and len(album_tracks["items"]) == len(TRACKS)
    _, idle_search = answers("/v1/search", {"query": ["Idle"]}, f"Bearer {TOKEN}")
    assert idle_search["albums"]["items"][0]["id"] == ALBUM_IDLE and idle_search["tracks"]["items"] == []
    _, switch_search = answers("/v1/search", {"query": ["Switch"]}, f"Bearer {TOKEN}")
    assert switch_search["albums"]["items"][0]["id"] == ALBUM_SWITCH and switch_search["tracks"]["items"] == []
    _, steady_search = answers("/v1/search", {"query": ["Steady"]}, f"Bearer {TOKEN}")
    assert steady_search["albums"]["items"][0]["id"] == ALBUM_STEADY and steady_search["tracks"]["items"] == []
    _, tap_search = answers("/v1/search", {"query": ["Tap"]}, f"Bearer {TOKEN}")
    assert tap_search["albums"]["items"][0]["id"] == ALBUM_TAP and tap_search["tracks"]["items"] == []
    assert paused_or_stopped_lines("12-23 19:00:00.000 I/pubky-music: the app's own player: opening /v1/sources/tidal/stream/1\n"
                                   "12-23 19:00:01.000 I/pubky-music: the app's own player: playing /v1/sources/tidal/stream/1") == []
    assert len(paused_or_stopped_lines("12-23 19:00:01.000 I/pubky-music: the app's own player: paused /v1/sources/tidal/stream/1\n"
                                       "12-23 19:00:02.000 I/pubky-music: the app's own player: stopped ")) == 2
    assert answers("/v1/nothing", {}, f"Bearer {TOKEN}") is None
    assert fetched_stamp(2001, "12-23 19:00:15.123 I/pubky-music: phone mode: TIDAL full track fetched track=2001 bytes=123") is not None
    assert fetched_stamp(2001, "12-23 19:00:15.123 I/pubky-music: phone mode: TIDAL full track fetched track=2002 bytes=123") is None
    row_node = '<node text="1 Play Slow Idle Song Slow Idle Song 0:20 More for Slow Idle Song" class="android.widget.Button" bounds="[15,300][305,360]" />'
    assert row_named("Slow Idle Song")(row_node)
    assert not row_named("Slow Idle Song")('<node text="Now playing: Slow Idle Song" class="android.widget.Button" />')
    assert not row_named("Slow Idle Song")('<node text="More for Slow Idle Song" class="android.widget.Button" />')
    assert not row_named("Slow Idle Song")('<node text="Slow Idle Song" class="android.widget.EditText" />')
    # ui_nodes() with adb stubbed: another app's "isn't responding" dialog over the notification
    # prompt is answered (the launcher closed, any other waited for), then the prompt is refused; the
    # app's own dialog fails at once
    def node(text, rid, bounds):
        return f'<node index="0" text="{text}" resource-id="{rid}" package="android" bounds="{bounds}" />'

    def anr(title):
        return [node(title, "android:id/alertTitle", "[40,246][280,292]"),
                node("Close app", "android:id/aerr_close", "[16,307][304,355]"),
                node("Wait", "android:id/aerr_wait", "[16,355][304,403]")]
    prompt = [node("Don't allow", "", "[48,395][272,427]")]
    page = ['<node index="0" text="" class="android.widget.EditText" bounds="[20,80][300,124]" />']

    def on_screens(screens, fn):
        """fn() with adb showing `screens` in turn (each tap moves to the next); returns (result, taps)."""
        taps = []
        asking = "  mCurrentFocus=Window{b2bed1b u0 com.google.android.permissioncontroller/com.android.permissioncontroller.permission.ui.GrantPermissionsActivity}\n"
        app_focus = f"  mCurrentFocus=Window{{a844148 u0 {PKG}/{PKG}.MainActivity}}\n"

        def fake_adb(*args, check=True):
            if args[:2] == ("shell", "input"):
                taps.append(args[3:])
                screens.pop(0)
            if args[:3] == ("shell", "dumpsys", "window"):
                return asking if screens and screens[0] == prompt else app_focus
            return "".join(screens[0]) if args[:2] == ("exec-out", "cat") else ""
        g = globals()
        real = (g["adb"], g["log"], time.sleep)
        g["adb"], g["log"], time.sleep = fake_adb, (lambda m: None), (lambda s: None)
        try:
            return fn(), taps
        finally:
            g["adb"], g["log"], time.sleep = real

    nodes, taps = on_screens([anr("Pixel Launcher isn't responding"), prompt, page], ui_nodes)
    assert taps == [("160", "331"), ("160", "411")], taps
    assert nodes == page, nodes
    nodes, taps = on_screens([anr("System UI isn't responding"), page], ui_nodes)
    assert taps == [("160", "379")] and nodes == page, taps

    # ui_nodes() taps "Don't allow" only while the permission dialog has focus; a stale dump
    # after closing is not tapped again and does not block waiting once the dialog clears
    dialog = '<node index="0" text="Don\u2019t allow" resource-id="com.android.permissioncontroller:id/permission_deny_button" package="com.google.android.permissioncontroller" bounds="[48,383][272,439]" />'
    search_page = '<node index="0" text="" resource-id="search" class="android.widget.EditText" bounds="[20,80][300,124]" />'
    asking = "  mCurrentFocus=Window{b2bed1b u0 com.google.android.permissioncontroller/com.android.permissioncontroller.permission.ui.GrantPermissionsActivity}\n"
    app_focus = f"  mCurrentFocus=Window{{a844148 u0 {PKG}/{PKG}.MainActivity}}\n"

    def refuse(screens, fn=ui_nodes):
        taps, dumps, at = [], [0], [-1]

        def fake_adb(*args, check=True):
            if args[:3] == ("shell", "uiautomator", "dump"):
                dumps[0] += 1
                at[0] = min(at[0] + 1, len(screens) - 1)
            elif args[:2] == ("exec-out", "cat"):
                return screens[at[0]][0]
            elif args[:3] == ("shell", "dumpsys", "window"):
                return screens[at[0]][1]
            elif args[:3] == ("shell", "input", "tap"):
                taps.append(args[3:])
            return ""

        g = globals()
        real = (g["adb"], g["log"], time.sleep)
        g["adb"], g["log"], time.sleep = fake_adb, (lambda m: None), (lambda s: None)
        try:
            res = fn()
            return len(taps), dumps[0], res
        finally:
            g["adb"], g["log"], time.sleep = real

    taps, _, nodes = refuse([(dialog, asking), (dialog, app_focus), (search_page, app_focus)])
    assert taps == 1 and not any(PROMPT.search(n) for n in nodes), f"stale dump tapped again (taps={taps}, nodes={nodes})"
    taps, _, nodes = refuse([(dialog, asking), (dialog, asking), (search_page, app_focus)])
    assert taps == 2 and not any(PROMPT.search(n) for n in nodes), f"open prompt not tapped again (taps={taps}, nodes={nodes})"
    taps, dumps, node_hit = refuse(
        [(dialog, asking)] + [(dialog, app_focus)] * 4 + [(search_page, app_focus)],
        lambda: until("the search box", lambda: find(lambda n: 'resource-id="search"' in n), timeout=5, every=0),
    )
    assert taps == 1 and 'resource-id="search"' in node_hit, (taps, dumps, node_hit)
    taps, dumps, nodes = refuse([(dialog, app_focus)] * 10)
    assert taps == 0 and dumps == 4, (taps, dumps, nodes)
    assert permission_window(asking.replace("com.google.android.permissioncontroller/", "com.android.permissioncontroller/"))
    assert not permission_window("  mCurrentFocus=null\n")
    assert not permission_window(app_focus)

    def own_dialog():
        try:
            until("the search box", lambda: find(lambda n: "EditText" in n), timeout=1)
        except AppNotResponding as e:
            return str(e)
    said, taps = on_screens([anr("Odeion isn't responding"), page], own_dialog)
    assert said == "the app itself is not responding (\"Odeion isn't responding\")" and taps == [], (said, taps)
    nodes, taps = on_screens([anr("Odeion isn't responding"), page], lambda: ui_nodes(evidence=True))
    assert any("Odeion" in n for n in nodes) and taps == [], "the failure's evidence keeps the app's own dialog"
    recents_nodes = [
        '<node index="0" text="Clear all" resource-id="com.google.android.apps.nexuslauncher:id/clear_all" package="com.google.android.apps.nexuslauncher" bounds="[33,280][129,328]" />',
        '<node index="1" text="" resource-id="com.google.android.apps.nexuslauncher:id/task" package="com.google.android.apps.nexuslauncher" content-desc="Odeion" bounds="[178,52][320,492]" />',
    ]
    assert recents_card(recents_nodes) == (178, 52, 320, 492), recents_card(recents_nodes)
    assert recents_card(['<node package="to.synonym.pubkymusic" content-desc="Odeion" bounds="[0,0][320,640]" />']) is None
    # type_into() retries focus tap if keyboard isn't shown yet and avoids extra dump on miss
    taps_seen = [0]
    cmds = []

    def fake_adb_type(*args, check=True):
        cmds.append(args)
        if args == ("shell", "dumpsys", "input_method"):
            return f"mInputShown={'true' if taps_seen[0] >= 2 else 'false'}"
        if args[:3] == ("shell", "input", "tap"):
            taps_seen[0] += 1
            return ""
        if args[:2] == ("exec-out", "cat"):
            held = "Switch" if taps_seen[0] >= 2 and ("shell", "input", "text", "Switch") in cmds else "Fixture"
            return f'<node text="{held}" resource-id="search" class="android.widget.EditText" bounds="[45,42][257,65]" />'
        return ""

    g = globals()
    real = (g["adb"], g["log"], time.sleep)
    g["adb"], g["log"], time.sleep = fake_adb_type, (lambda m: None), (lambda s: None)
    try:
        type_into(lambda n: 'resource-id="search"' in n, "the search box", "Switch")
    finally:
        g["adb"], g["log"], time.sleep = real
    assert taps_seen[0] == 2 and ("shell", "input", "text", "Switch") in cmds, (taps_seen, cmds)
    # purple_play_pill + png_pixels detect a bright purple button pill in content area cleanly
    pw, ph = 320, 640
    pill_rows = []
    for y in range(ph):
        row = bytearray([0])
        for x in range(pw):
            if 382 <= y <= 424 and 14 <= x <= 92:
                row.extend((140, 110, 240))
            else:
                row.extend((18, 18, 22))
        pill_rows.append(bytes(row))
    def png_chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    syn_png = (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", struct.pack(">IIBBBBB", pw, ph, 8, 2, 0, 0, 0))
        + png_chunk(b"IDAT", zlib.compress(b"".join(pill_rows)))
        + png_chunk(b"IEND", b"")
    )
    dec = png_pixels(syn_png)
    assert dec and purple_play_pill(*dec) == (14, 382, 92, 424), dec and purple_play_pill(*dec)
    # Paeth filter (type 4) uses upper-left from prior row (prev), not current row
    paeth_rows = bytes([
        0, 0, 0, 0, 10, 0, 0,   # row 0: c=(0,0,0), b=(10,0,0)
        4, 30, 0, 0, 0, 0, 0,   # row 1: a=(30,0,0), next pred must pick a=30 (buggy c=a picks b=10)
    ])
    paeth_png = (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0))
        + png_chunk(b"IDAT", zlib.compress(paeth_rows))
        + png_chunk(b"IEND", b"")
    )
    paeth_dec = png_pixels(paeth_png)
    assert paeth_dec == (2, 2, [[(0, 0, 0), (10, 0, 0)], [(30, 0, 0), (30, 0, 0)]]), paeth_dec
    assert ocr_nodes(b"bad") == []
    # A song row in search: OCR and new WebViews say its title first, API 30's WebView reads the whole
    # row as one button that starts with "Play" (nightly run 52662450447)
    for row in ("Jamendo Fixture Tone",
                "Play Jamendo Fixture Tone Jamendo Fixture Tone Fixture Composer 0:14 More for Jamendo Fixture Tone"):
        assert JAMENDO_ROW(f'<node text="{row}" content-desc="" bounds="[15,429][305,489]" />'), row
    for other in ("Results for “Jamendo”", "jamendo Jamendo 1", "More for Jamendo Fixture Tone",
                  "Now playing: Jamendo Fixture Tone, Fixture Composer",
                  "Play Fixture Tone Fixture Tone Fixture Artist 0:18 More for Fixture Tone"):
        assert not JAMENDO_ROW(f'<node text="{other}" content-desc="" bounds="[15,369][305,429]" />'), other
    # open_album() scrolls past top banners when Play is visible in OCR mode before tracks appear
    swipes = []
    real_open = (g["adb"], g["log"], time.sleep)
    def fake_open_adb(*args, check=True):
        if args[:3] == ("shell", "input", "swipe"):
            swipes.append(args)
            return ""
        if args[:2] == ("exec-out", "cat"):
            if swipes:
                return '<node text="Slow Switch Song" resource-id="" bounds="[57,360][200,380]" />'
            return '<node text="Slow Switch Album" resource-id="" bounds="[142,269][248,308]" /><node text="Play" resource-id="iplay" bounds="[14,405][92,448]" />'
        return ""
    g["adb"], g["log"], time.sleep = fake_open_adb, (lambda m: None), (lambda s: None)
    try:
        open_album("Slow Switch Album", "Slow Switch Song")
    finally:
        g["adb"], g["log"], time.sleep = real_open
    assert len(swipes) == 1, swipes
    # The album's tags push Play under the mini player: only the line over the title says the page is open
    swipes = []
    def fake_tall_adb(*args, check=True):
        if args[:3] == ("shell", "input", "swipe"):
            swipes.append(args)
            return ""
        if args[:2] == ("exec-out", "cat"):
            if len(swipes) >= 3:
                return '<node text="Slow Switch Song" resource-id="" bounds="[57,360][200,380]" />'
            return '<node text="ALBUM ON TIDAL" resource-id="" bounds="[142,241][259,252]" /><node text="Slow Switch Album" resource-id="" bounds="[142,269][248,308]" />'
        return ""
    g["adb"], g["log"], time.sleep = fake_tall_adb, (lambda m: None), (lambda s: None)
    try:
        open_album("Slow Switch Album", "Slow Switch Song")
    finally:
        g["adb"], g["log"], time.sleep = real_open
    assert len(swipes) == 3, swipes
    if shutil.which("tesseract"):
        ocr = ocr_nodes(syn_png)
        assert any('package="ocr"' in n for n in ocr), ocr
        assert any('resource-id="iplay"' in n and 'text="Play"' in n for n in ocr), ocr
        assert any('resource-id="search"' in n for n in ocr), ocr
        # When uiautomator times out ("ERROR: could not get idle state."), ui_nodes() falls back to OCR
        real_sub_run = subprocess.run
        g["NO_IDLE_UNTIL"] = 0.0
        def fake_idle_adb(*args, check=True):
            if args[:2] == ("shell", "uiautomator"):
                return "ERROR: could not get idle state."
            return ""
        def fake_sub_run(*args, **kwargs):
            if args and args[0][:3] == ["adb", "exec-out", "screencap"]:
                return subprocess.CompletedProcess(args[0], 0, stdout=syn_png, stderr=b"")
            return real_sub_run(*args, **kwargs)
        real_adb_idle = g["adb"]
        g["adb"], subprocess.run = fake_idle_adb, fake_sub_run
        try:
            fb_nodes = ui_nodes()
        finally:
            g["adb"], subprocess.run, g["NO_IDLE_UNTIL"] = real_adb_idle, real_sub_run, 0.0
        assert any('resource-id="iplay"' in n for n in fb_nodes), fb_nodes
    # radio_podcasts_answers serves stand-in radio directory, SomaFM & iTunes Search cleanly
    rs = radio_podcasts_answers("/json/stations/search", {"name": ["jazz"]})
    assert rs and rs[0] == 200 and rs[1][0]["stationuuid"] == RADIO_STATION_ID, rs
    ps = radio_podcasts_answers("/search", {"term": ["synth"]})
    assert ps and ps[0] == 200 and ps[1]["results"][0]["collectionName"] == "Fixture Podcast Show", ps
    # API 30 WebView 83 opens the Jamendo item page when row link is tapped; Play (`iplay`) under
    # the mini player must scroll into view and be tapped once so playback starts
    jam_swipes = []
    jam_taps = []
    jam_logs = [""]
    real_jam = (g["adb"], g["logcat"], g["log"], time.sleep)
    def fake_jam_adb(*args, check=True):
        if args[:3] == ("shell", "input", "swipe"):
            jam_swipes.append(args)
            return ""
        if args[:3] == ("shell", "input", "tap"):
            jam_taps.append((int(args[3]), int(args[4])))
            if 14 <= int(args[3]) <= 94 and int(args[4]) < 508:
                jam_logs[0] = (
                    f"12-30 09:50:01.000 I/pubky-music( 5406):  INFO pm_desktop_lib::native: "
                    f"the app's own player: playing /v1/sources/jamendo/stream/{JAMENDO_TRACK}, "
                    f"PCM 16/44.1kHz 2ch -> PCM 16/44.1kHz 2ch, path bit_perfect\n"
                )
            return ""
        if args[:2] == ("exec-out", "cat"):
            y1, y2 = (380, 424) if jam_swipes else (532, 576)
            return (
                '<node text="SONG ON JAMENDO" resource-id="" bounds="[142,240][306,255]" />'
                f'<node text="Play" resource-id="iplay" bounds="[14,{y1}][94,{y2}]" />'
                '<node text="Now playing: Slow Tap Song, Fixture Artist" resource-id="np" bounds="[0,520][134,584]" />'
            )
        return ""
    g["adb"], g["logcat"], g["log"], time.sleep = (
        fake_jam_adb, (lambda: jam_logs[0]), (lambda m: None), (lambda s: None)
    )
    try:
        jm = wait_jamendo_play(0, timeout=0.05)
    finally:
        g["adb"], g["logcat"], g["log"], time.sleep = real_jam
    assert jm and str(JAMENDO_TRACK) in jm.group(2), jm
    assert len(jam_swipes) == 1 and jam_taps == [(54, 402)], (jam_swipes, jam_taps)
    print("android-phone-mode self-test: ok")


if __name__ == "__main__":
    if SELF_TEST:
        self_test()
    else:
        run()
