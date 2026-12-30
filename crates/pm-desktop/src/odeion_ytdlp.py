"""In-process yt-dlp bridge for Android APK phone mode (Option B).

Loaded lazily from Python 3.14 (`_odeion` built-in extension module providing guarded HTTP via
Rust `pm_sources::guarded` + JS challenge evaluation via MIT `rquickjs`).
"""

from __future__ import annotations

import importlib.abc
import importlib.machinery
import math
import os
import sys
import types


class _JniDynloadFinder(importlib.abc.MetaPathFinder):
    """Loads CPython extension modules from `nativeLibraryDir` or `<apk>!/lib/<abi>`."""

    def __init__(self, lib_dir: str, dynload_csv: str = "") -> None:
        self.lib_dir = lib_dir
        self._libs = {s.strip() for s in dynload_csv.split(",") if s.strip()} if dynload_csv else None

    def find_spec(self, fullname: str, path, target=None):
        leaf = fullname.rsplit(".", 1)[-1]
        filename = f"libpy_{leaf}.so"
        if "!/" in self.lib_dir:
            if self._libs is None or leaf in self._libs:
                origin = f"{self.lib_dir}/{filename}"
                return importlib.machinery.ModuleSpec(
                    fullname,
                    importlib.machinery.ExtensionFileLoader(fullname, origin),
                    origin=origin,
                )
            return None
        cand = os.path.join(self.lib_dir, filename)
        if os.path.isfile(cand):
            return importlib.machinery.ModuleSpec(
                fullname,
                importlib.machinery.ExtensionFileLoader(fullname, cand),
                origin=cand,
            )
        return None


try:
    import _odeion  # type: ignore[import-not-found]
    if getattr(_odeion, "native_lib_dir", "") and not any(isinstance(f, _JniDynloadFinder) for f in sys.meta_path):
        sys.meta_path.insert(
            0,
            _JniDynloadFinder(_odeion.native_lib_dir, getattr(_odeion, "dynload_libs", "")),
        )
except ImportError:
    pass

import base64
import io
import json
import urllib.parse


class _Cancelled(BaseException):
    pass


def _check_cancel() -> None:
    try:
        import _odeion  # type: ignore[import-not-found]
        fn = getattr(_odeion, "is_cancelled", None)
        if fn and fn(None):
            raise _Cancelled("YouTube lookup cancelled")
    except ImportError:
        pass


def _install_minimal_ssl() -> None:
    """Provides Python's `ssl` constants/types without shipping OpenSSL; all HTTP runs through `_odeion`."""
    if "ssl" in sys.modules:
        return
    try:
        import _ssl  # noqa: F401
        return
    except Exception:
        pass
    ssl_mod = types.ModuleType("ssl")
    for name in (
        "SSLError",
        "CertificateError",
        "SSLEOFError",
        "SSLZeroReturnError",
        "SSLWantReadError",
        "SSLWantWriteError",
        "SSLSyscallError",
    ):
        setattr(ssl_mod, name, type(name, (OSError,), {}))
    for name, val in (
        ("CERT_NONE", 0),
        ("CERT_OPTIONAL", 1),
        ("CERT_REQUIRED", 2),
        ("PROTOCOL_TLS_CLIENT", 16),
        ("PROTOCOL_TLS", 2),
        ("OP_NO_SSLv2", 0),
        ("OP_NO_SSLv3", 0),
        ("OP_NO_COMPRESSION", 0),
        ("HAS_SNI", True),
        ("VerifyFlags", type("VerifyFlags", (), {"VERIFY_X509_STRICT": 0})),
    ):
        setattr(ssl_mod, name, val)

    class _DummyCtx:
        check_hostname = True
        verify_mode = 2
        options = 0
        minimum_version = 0
        maximum_version = 0
        verify_flags = 0

        def set_ciphers(self, *_a) -> None:
            pass

        def load_verify_locations(self, *_a, **_k) -> None:
            pass

        def load_default_certs(self, *_a, **_k) -> None:
            pass

        def set_alpn_protocols(self, *_a) -> None:
            pass

    ssl_mod.SSLContext = _DummyCtx
    ssl_mod.create_default_context = lambda *_a, **_k: _DummyCtx()
    ssl_mod._create_unverified_context = lambda *_a, **_k: _DummyCtx()
    ssl_mod.TLSVersion = types.SimpleNamespace(
        TLSv1_2=771,
        TLSv1_3=772,
        MINIMUM_SUPPORTED=0,
        MAXIMUM_SUPPORTED=0,
    )
    sys.modules["ssl"] = ssl_mod


_BOOTED = False
_ACTIVE_OVERRIDE: str | None = None
_REWRITE_BASES: dict[str, str] = {}


def _rewrite_url(url: str) -> str:
    for prefix, target_base in _REWRITE_BASES.items():
        if target_base and url.startswith(prefix):
            return target_base + url[len(prefix):]
    return url


def boot(native_lib_dir: str) -> None:
    global _BOOTED
    if _BOOTED:
        return
    if native_lib_dir and not any(isinstance(f, _JniDynloadFinder) for f in sys.meta_path):
        sys.meta_path.insert(0, _JniDynloadFinder(native_lib_dir))
    _install_minimal_ssl()
    for blocked in ("_hashlib", "_sqlite3", "_ctypes"):
        if blocked not in sys.modules:
            sys.modules[blocked] = None  # type: ignore[assignment]

    import _odeion  # type: ignore[import-not-found]
    import yt_dlp  # noqa: F401
    import yt_dlp.networking as _net
    from yt_dlp.networking.common import (
        RequestHandler,
        Response,
        _REQUEST_HANDLERS,
        register_preference,
        register_rh,
    )
    from yt_dlp.networking.exceptions import HTTPError, TransportError
    from yt_dlp.extractor.youtube.jsc._builtin.ejs import EJSBaseJCP
    from yt_dlp.extractor.youtube.jsc.provider import (
        register_preference as register_jsc_preference,
        register_provider as register_jsc_provider,
    )
    from yt_dlp.extractor.youtube.pot._provider import BuiltinIEContentProvider
    from yt_dlp.utils._jsruntime import JsRuntimeInfo

    # Force every yt-dlp HTTP request through Odeion's SSRF-guarded Rust client.
    _REQUEST_HANDLERS.clear()
    _net._REQUEST_HANDLERS = _REQUEST_HANDLERS  # type: ignore[attr-defined]

    @register_rh
    class OdeionRH(RequestHandler):
        _SUPPORTED_URL_SCHEMES = ("http", "https")
        _SUPPORTED_PROXY_SCHEMES = ()
        _SUPPORTED_FEATURES = ()
        RH_NAME = "odeion"
        RH_KEY = "Odeion"

        def _check_extensions(self, extensions) -> None:
            super()._check_extensions(extensions)
            extensions.pop("cookiejar", None)
            extensions.pop("timeout", None)
            extensions.pop("legacy_ssl", None)

        def _send(self, request):
            _check_cancel()
            headers = {str(k): str(v) for k, v in self._get_headers(request).items()}
            # Phone mode never sends YouTube cookies or account headers.
            headers.pop("Cookie", None)
            headers.pop("cookie", None)
            body_raw = b""
            if request.data is not None:
                if isinstance(request.data, (bytes, bytearray)):
                    body_raw = bytes(request.data)
                elif hasattr(request.data, "read"):
                    body_raw = request.data.read()
                else:
                    body_raw = b"".join(request.data)
            url = _rewrite_url(request.url)
            raw_timeout = self._calculate_timeout(request)
            timeout_ms = (
                int(raw_timeout * 1000)
                if isinstance(raw_timeout, (int, float)) and math.isfinite(raw_timeout)
                else 20000
            )
            req_payload = {
                "method": request.method or "GET",
                "url": url,
                "headers": headers,
                "body_b64": base64.b64encode(body_raw).decode("ascii") if body_raw else "",
                "timeout_ms": timeout_ms,
            }
            try:
                raw_resp = _odeion.http_fetch(json.dumps(req_payload))
                parsed = json.loads(raw_resp)
            except Exception as exc:
                _check_cancel()
                raise TransportError(cause=exc) from exc
            _check_cancel()
            resp_bytes = base64.b64decode(parsed.get("body_b64", ""))
            resp_headers = dict(parsed.get("headers", []))
            status = int(parsed.get("status", 502))
            resp = Response(
                io.BytesIO(resp_bytes),
                url=parsed.get("url", url),
                headers=resp_headers,
                status=status,
            )
            if status >= 400:
                raise HTTPError(resp)
            return resp

    @register_preference(OdeionRH)
    def _odeion_rh_pref(_handler, _request) -> int:
        return 100_000

    @register_jsc_provider
    class OdeionQuickJSJCP(EJSBaseJCP, BuiltinIEContentProvider):
        PROVIDER_NAME = "odeion-quickjs"
        JS_RUNTIME_NAME = "odeion-quickjs"
        _INFO = JsRuntimeInfo(
            name="quickjs-ng",
            path="in-process",
            version="0.15.0",
            version_tuple=(0, 15, 0),
            supported=True,
        )

        @property
        def runtime_info(self):
            return self._INFO

        def is_available(self) -> bool:
            return True

        def _run_js_runtime(self, stdin: str, /) -> str:
            _check_cancel()
            out = _odeion.eval_js(stdin)
            _check_cancel()
            return out

    @register_jsc_preference(OdeionQuickJSJCP)
    def _odeion_jsc_pref(_provider, _requests) -> int:
        return 10_000

    _BOOTED = True


def _clean_artist(entry: dict) -> str | None:
    artist = entry.get("artist") or entry.get("creator") or entry.get("uploader") or entry.get("channel")
    if not isinstance(artist, str):
        return None
    artist = artist.strip()
    if artist.endswith(" - Topic"):
        artist = artist[:-8].strip()
    return artist or None


def _pick_thumb(entry: dict) -> str | None:
    thumb = entry.get("thumbnail")
    if isinstance(thumb, str) and thumb.startswith(("http://", "https://")):
        return thumb
    for t in reversed(entry.get("thumbnails") or []):
        if isinstance(t, dict):
            u = t.get("url")
            if isinstance(u, str) and u.startswith(("http://", "https://")):
                return u
    return None


def _duration_ms(entry: dict) -> int | None:
    d = entry.get("duration")
    if isinstance(d, (int, float)) and d > 0:
        return int(d * 1000)
    return None


def _ydl_opts(extra: dict | None = None) -> dict:
    opts = {
        "quiet": True,
        "no_warnings": True,
        "ignoreconfig": True,
        "no_color": True,
        "noprogress": True,
        "cachedir": False,
        "noplaylist": True,
        "socket_timeout": 20,
        "retries": 1,
        "nocheckcertificate": False,
        "js_runtimes": {},
    }
    if extra:
        opts.update(extra)
    return opts


def _search(req: dict) -> list[dict]:
    import yt_dlp

    q = str(req.get("query", "")).strip()
    if not q:
        return []
    limit = max(1, min(int(req.get("limit", 12)), 25))
    music_base = (req.get("music_base") or "").rstrip("/")
    web_base = (req.get("web_base") or "").rstrip("/")
    watch_base = (req.get("watch_base") or music_base or web_base).rstrip("/")
    targets = []
    rewrites = {}
    if music_base:
        rewrites["https://music.youtube.com"] = music_base
        rewrites["https://youtubei.googleapis.com"] = watch_base or music_base
        targets.append((f"https://music.youtube.com/search?q={urllib.parse.quote_plus(q)}&sp=EgWKAQIIAWoKEAoQAxAEEAkQBQ%3D%3D", True))
    elif web_base:
        rewrites["https://www.youtube.com"] = web_base
        rewrites["https://youtubei.googleapis.com"] = web_base
        targets.append((f"https://www.youtube.com/results?search_query={urllib.parse.quote_plus(q)}", False))
    else:
        targets.append((f"https://music.youtube.com/search?q={urllib.parse.quote_plus(q)}&sp=EgWKAQIIAWoKEAoQAxAEEAkQBQ%3D%3D", True))
        targets.append((f"ytsearch{limit}:{q}", False))

    last_err = None
    _REWRITE_BASES.clear()
    _REWRITE_BASES.update(rewrites)
    try:
        for target, music_site in targets:
            _check_cancel()
            try:
                with yt_dlp.YoutubeDL(_ydl_opts({"extract_flat": "in_playlist", "playlist_items": f"1:{limit}"})) as ydl:
                    info = ydl.extract_info(target, download=False)
                _check_cancel()
                entries = (info or {}).get("entries") or []
                out = []
                for e in entries:
                    if not isinstance(e, dict):
                        continue
                    vid = e.get("id")
                    title = e.get("title")
                    if not isinstance(vid, str) or len(vid) != 11 or not isinstance(title, str) or not title.strip():
                        continue
                    year = None
                    ud = e.get("upload_date") or e.get("release_date")
                    if isinstance(ud, str) and len(ud) >= 4 and ud[:4].isdigit():
                        year = int(ud[:4])
                    out.append(
                        {
                            "id": vid,
                            "title": title.strip(),
                            "artist": _clean_artist(e),
                            "album": e.get("album") if isinstance(e.get("album"), str) else None,
                            "duration_ms": _duration_ms(e),
                            "thumbnail": _pick_thumb(e),
                            "year": year,
                            "music_site": music_site,
                        }
                    )
                if out or music_base or web_base:
                    return out
            except _Cancelled:
                raise
            except Exception as exc:
                _check_cancel()
                last_err = str(exc)
    finally:
        _REWRITE_BASES.clear()
    if last_err:
        raise RuntimeError(last_err)
    return []


def _resolve(req: dict) -> dict:
    import yt_dlp

    vid = str(req["id"]).strip()
    watch_base = (req.get("watch_base") or "").rstrip("/")
    url = f"https://www.youtube.com/watch?v={vid}"
    fmt = req.get("format") or "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio"
    _REWRITE_BASES.clear()
    if watch_base:
        _REWRITE_BASES["https://www.youtube.com"] = watch_base
        _REWRITE_BASES["https://m.youtube.com"] = watch_base
        _REWRITE_BASES["https://youtubei.googleapis.com"] = watch_base
    try:
        with yt_dlp.YoutubeDL(_ydl_opts({"format": fmt})) as ydl:
            info = ydl.extract_info(url, download=False)
        _check_cancel()
    finally:
        _REWRITE_BASES.clear()
    if not isinstance(info, dict):
        raise RuntimeError("YouTube returned no track info")
    stream_url = info.get("url")
    ext = info.get("ext")
    if not isinstance(stream_url, str) or not stream_url.startswith(("http://", "https://")):
        for f in reversed(info.get("formats") or []):
            if isinstance(f, dict) and f.get("acodec") not in (None, "none") and f.get("vcodec") in (None, "none"):
                u = f.get("url")
                if isinstance(u, str) and u.startswith(("http://", "https://")):
                    stream_url = u
                    ext = f.get("ext") or ext
                    break
    if not isinstance(stream_url, str) or not stream_url.startswith(("http://", "https://")):
        raise RuntimeError("YouTube returned no audio stream URL")
    ua = None
    http_headers = info.get("http_headers")
    if isinstance(http_headers, dict):
        raw_ua = http_headers.get("User-Agent")
        if isinstance(raw_ua, str) and raw_ua.strip():
            ua = raw_ua.strip()
    return {
        "id": vid,
        "title": str(info.get("title") or vid).strip(),
        "artist": _clean_artist(info),
        "duration_ms": _duration_ms(info),
        "thumbnail": _pick_thumb(info),
        "stream_url": stream_url,
        "mime": info.get("mime_type") if isinstance(info.get("mime_type"), str) else None,
        "ext": ext if isinstance(ext, str) else None,
        "user_agent": ua,
    }


def _set_override(zip_path: str | None) -> None:
    global _BOOTED, _ACTIVE_OVERRIDE
    prev = _ACTIVE_OVERRIDE
    if prev:
        sys.path = [p for p in sys.path if os.path.normpath(p) != prev]
        _ACTIVE_OVERRIDE = None
    next_path = os.path.normpath(zip_path) if zip_path and os.path.isfile(zip_path) else None
    if next_path:
        sys.path = [next_path] + [p for p in sys.path if os.path.normpath(p) != next_path]
        _ACTIVE_OVERRIDE = next_path
    for k in [k for k in sys.modules if k == "yt_dlp" or k.startswith(("yt_dlp.", "yt_dlp_ejs"))]:
        sys.modules.pop(k, None)
    import importlib
    import zipimport
    zipimport._zip_directory_cache.clear()
    importlib.invalidate_caches()
    _BOOTED = False
    if next_path:
        try:
            import yt_dlp  # noqa: F401
        except Exception:
            sys.path = [p for p in sys.path if os.path.normpath(p) != next_path]
            if prev:
                sys.path = [prev] + [p for p in sys.path if os.path.normpath(p) != prev]
            _ACTIVE_OVERRIDE = prev
            for k in [k for k in sys.modules if k == "yt_dlp" or k.startswith(("yt_dlp.", "yt_dlp_ejs"))]:
                sys.modules.pop(k, None)
            zipimport._zip_directory_cache.clear()
            importlib.invalidate_caches()
            raise


def handle(req_json: str) -> str:
    req = json.loads(req_json)
    op = req.get("op")
    if op == "set_override":
        _set_override(req.get("zip_path"))
        return json.dumps({"ok": True})
    boot(str(req.get("native_lib_dir") or ""))
    if op == "version":
        import yt_dlp.version
        return json.dumps({"ok": True, "version": str(yt_dlp.version.__version__)})
    if op == "search":
        return json.dumps({"ok": True, "entries": _search(req)})
    if op == "resolve":
        return json.dumps({**_resolve(req), "ok": True})
    raise RuntimeError(f"unknown op: {op}")
