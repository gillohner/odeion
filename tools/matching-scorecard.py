#!/usr/bin/env python3
"""How well a running node knows a song, whichever service it comes from.

Takes about 60 real songs (the library, TIDAL, Qobuz) and prints, per source: how many have a name,
a MusicBrainz song, and a link on each other service, on the song page, in a row (queue, Recently
played, Bookmarks, collections ask the same) and in search; and what was joined wrongly.

  PM_TOKEN=... python3 tools/matching-scorecard.py [--node http://127.0.0.1:7788]
      [--songs songs.json]   the same songs as an earlier run (its "songs" line), so runs compare
      [--sources library,deezer]   other services than TIDAL and Qobuz (a node without sign-ins)
      [--list]               each song with what is missing, not only the numbers

The first run over new songs makes the node learn about them, so its numbers are lower than the
next one's: compare second runs (same --songs) with second runs, never a first with a second.

It only reads (GET, and POST /v1/discover/describe, which answers names), changes nothing in the
library, and never prints the token. It reads the history and queues only to count the nameless.
"""
import argparse, json, os, re, sys, time, urllib.parse, urllib.request

# What to search for on the services (the first song of each is taken); the library's songs are
# taken evenly from all of it
QUERIES = [
    "Dr. Peacock Trip to Ireland", "Sefa Schopenhauer", "Dudu.wav La dune aux épaves", "Billx Remix",
    "Angerfist Raise Your Fist", "Floorplan Never Grow Old", "Charlotte de Witte Sgadi Li Mi",
    "Queen Bohemian Rhapsody", "Queen Bohemian Rhapsody Live Aid", "Daft Punk One More Time",
    "Daft Punk Around the World", "The Prodigy Firestarter", "Nirvana Come As You Are",
    "Nirvana About a Girl Unplugged", "Pink Floyd Time Remastered", "The Beatles Come Together Remastered",
    "Massive Attack Teardrop", "Eminem Lose Yourself", "Moby Porcelain", "Robin Schulz Prayer in C Remix",
]
SOURCES = ("library", "tidal", "qobuz")
LIBRARY_SONGS = 20
SERVICES = {
    "library": r"^$", "tidal": r"(^|\.)tidal\.com$", "qobuz": r"(^|\.)qobuz\.com$",
    "spotify": r"(^|\.)spotify\.com$", "apple": r"^(music|itunes|geo\.music)\.apple\.com$",
    "youtube": r"(^|\.)(youtube\.com|youtu\.be)$", "deezer": r"(^|\.)deezer\.com$",
    "soundcloud": r"(^|\.)soundcloud\.com$",
}
SITE_ONLY = re.compile(r"^(untitled\b.*|open qobuz|qobuz player widget|https?://.*|\w+:track:.*)?$", re.I)
VERSION = re.compile(r"\b(remix|live|acoustic|instrumental|karaoke|unplugged|extended|edit|demo|cover)\b", re.I)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is an error: following it would send the token wherever it points."""
    def redirect_request(self, *a):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


class Node:
    def __init__(self, base, token):
        self.base, self.token = base.rstrip("/"), token

    def text(self, path, body=None):
        req = urllib.request.Request(self.base + "/v1" + path, data=None if body is None else json.dumps(body).encode(),
                                     headers={"content-type": "application/json"})
        if self.token:
            req.add_header("authorization", "Bearer " + self.token)
        with OPENER.open(req, timeout=60) as r:
            return r.read().decode()

    def json(self, path, body=None):
        return json.loads(self.text(path, body))


def named(title):
    return bool(title) and not SITE_ONLY.match(title.strip())


def recording(uri):
    return bool(uri) and "musicbrainz.org/recording/" in uri


def service_of(version):
    """The service a link is on: by its address, as names and ids differ between releases."""
    if version.get("source") == "library" or str(version.get("uri") or "").startswith("track:"):
        return "library"
    host = urllib.parse.urlparse(version.get("url") or version.get("uri") or "").hostname or ""
    return next((s for s, rx in SERVICES.items() if re.search(rx, host)), None)


def links(versions):
    """(exact, maybe): the services a song is linked on, sure links and probable ones apart."""
    exact, maybe = set(), set()
    for v in versions or []:
        svc = service_of(v)
        if svc:
            (maybe if v.get("maybe") else exact).add(svc)
    return exact, maybe - exact


def search(node, query):
    found = {}
    for line in node.text("/search?limit=10&q=" + urllib.parse.quote(query)).splitlines():
        part = json.loads(line) if line.strip() else {}
        if part.get("source") in SOURCES:
            found[part["source"]] = [h for h in part.get("hits") or [] if h.get("kind") == "song"]
    return found


def other_version(a, b):
    """Whether two titles say different versions ("Song" and "Song (Live)")."""
    words = lambda t: {w.lower() for w in VERSION.findall(t or "")}
    return words(a) != words(b)


def wrong(a, b):
    lengths = [x.get("duration_ms") for x in (a, b)]  # (30 s: a preview's, not the song's)
    far = all(lengths) and 30000 not in lengths and abs(lengths[0] - lengths[1]) > 15000
    return other_version(a.get("title"), b.get("title")) or bool(far)


def pick(node):
    songs, seen = [], set()
    ids, page = [], [0]
    while page:  # (every id first: after songs were removed, the count says nothing about the last one)
        page = [t["id"] for t in node.json(f"/library/tracks?limit=500&after={page[-1]}")["tracks"]]
        ids += page
    for k in range(min(LIBRARY_SONGS, len(ids))):
        before = ids[k * len(ids) // min(LIBRARY_SONGS, len(ids))] - 1
        for t in node.json(f"/library/tracks?limit=1&after={before}")["tracks"]:
            artist = ((t.get("artists") or [{}])[0]).get("name") or ""
            seen.add(f"lib-{t['id']}")
            songs.append({"q": f"{artist} {t['title']}".strip(), "src": "library", "id": f"lib-{t['id']}",
                          "page": f"track:{t['id']}", "track_id": t["id"]})
    for q in QUERIES:
        found = search(node, q)
        for src in SOURCES[1:]:
            for h in found.get(src, []):
                if h["id"] not in seen:
                    seen.add(h["id"])
                    songs.append({"q": q, "src": src, "id": h["id"], "page": h.get("page") or h.get("uri"),
                                  "track_id": h.get("track_id")})
                    break
    return songs


def score(node, songs):
    rows, notes, searches = [], [], {}
    for s in songs:
        r, page = {"src": s["src"], "errors": 0}, {}
        try:
            found = searches.setdefault(s["q"], None) or search(node, s["q"])
            searches[s["q"]] = found
            mine = next((h for h in found.get(s["src"], []) if h["id"] == s["id"]
                         or (s["src"] == "library" and h.get("track_id") == s["track_id"])), None)
            r["search_found"], r["search_named"] = mine is not None, bool(mine and named(mine.get("title")))
            keys = set((mine or {}).get("keys") or [])
            r["search"] = set()
            for other in SOURCES:
                same = [h for h in found.get(other, []) if other != s["src"] and keys & set(h.get("keys") or [])]
                if same:
                    r["search"].add(other)
                for h in same:
                    if wrong(mine, h):
                        notes.append(f"search joins {s['id']} “{mine.get('title')}” with {h['id']} “{h.get('title')}”")
        except Exception as e:  # noqa: BLE001 (one song that fails is counted, not the end of the run)
            r["errors"] += 1; notes.append(f"search {s['q']}: {type(e).__name__}")
        try:
            t = time.time()
            page = node.json("/item/song/" + urllib.parse.quote(s["id"]))
            r["ms"] = round((time.time() - t) * 1000)
            r["page_named"] = named(page.get("title"))
            r["page_full"] = r["page_named"] and bool((page.get("artist") or {}).get("name")) and bool(page.get("image"))
            r["page_mb"] = recording(page.get("song_uri"))
            r["page"], r["page_maybe"] = links(page.get("also_on"))
            for v in page.get("also_on") or []:
                if service_of(v) in SOURCES[1:] and not v.get("maybe") and v.get("url"):
                    other = node.json("/discover/describe", {"uris": [v["url"]]})[0]
                    if named(other.get("title")) and named(page.get("title")) and other_version(page["title"], other["title"]):
                        notes.append(f"page {s['id']} “{page['title']}” links {v['url']} “{other['title']}”")
        except Exception as e:  # noqa: BLE001
            r["errors"] += 1; notes.append(f"page {s['id']}: {type(e).__name__}")
        try:
            uri = s["page"]
            if s["src"] == "library":  # (a library song's row is its MusicBrainz song, when it has one)
                uri = page.get("song_uri")
            if uri and not uri.startswith("track:"):
                row = node.json("/discover/describe", {"uris": [uri]})[0]
                r["row_named"] = named(row.get("title"))
                r["row"], r["row_maybe"] = links((row.get("also_on") or []) + (row.get("sources") or []))
        except Exception as e:  # noqa: BLE001
            r["errors"] += 1; notes.append(f"row {s['id']}: {type(e).__name__}")
        r["id"], r["q"] = s["id"], s["q"]
        rows.append(r)
    return rows, notes


def nameless(node):
    """(nameless, all) songs kept in the history, Recently played and the queues."""
    out = {}
    def count(what, get):
        try:
            items = get()
            out[what] = (sum(not named(i.get("title")) for i in items), len(items))
        except Exception as e:  # noqa: BLE001
            out[what] = (type(e).__name__, "?")
    count("history", lambda: [p.get("track") or p for p in (lambda d: d if isinstance(d, list) else d.get("plays") or d.get("listens") or d.get("history") or [])(node.json("/library/history?limit=200"))])
    count("recently played", lambda: node.json("/library/home").get("recently_played_items") or [])
    count("queues", lambda: [i for z in node.json("/zones") for i in node.json(f"/zones/{urllib.parse.quote(str(z['id']))}/queue")])
    return out


def table(rows):
    lines = []
    def line(name, test, only=lambda r: True):
        cells = []
        for src in SOURCES:
            of = [r for r in rows if r["src"] == src and only(r)]
            cells.append(f"{sum(bool(test(r)) for r in of)}/{len(of)}" if of else "-")
        lines.append(f"{name:40}" + "".join(f"{c:>10}" for c in cells))
    lines.append(f"{'songs from':40}" + "".join(f"{s:>10}" for s in SOURCES))
    line("song page: named", lambda r: r.get("page_named"))
    line("song page: name, artist, cover", lambda r: r.get("page_full"))
    line("song page: MusicBrainz song", lambda r: r.get("page_mb"))
    for svc in SERVICES:
        line(f"song page: on {svc}", lambda r: svc in r.get("page", ()), lambda r: r["src"] != svc)
        if svc not in SOURCES:
            line(f"song page: on {svc}, maybe", lambda r: svc in r.get("page_maybe", ()))
    line("row: asked (has an address)", lambda r: "row_named" in r)
    line("row: named, of those", lambda r: r.get("row_named"), lambda r: "row_named" in r)
    for svc in SERVICES:
        line(f"row: on {svc}, of those", lambda r: svc in r.get("row", ()), lambda r: "row" in r and r["src"] != svc)
    line("search: found", lambda r: r.get("search_found"))
    line("search: named, of those", lambda r: r.get("search_named"), lambda r: r.get("search_found"))
    for svc in SOURCES:
        line(f"search: joined with {svc}, of those", lambda r: svc in r.get("search", ()), lambda r: r.get("search_found") and r["src"] != svc)
    return lines


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--node", default="http://127.0.0.1:7788")
    ap.add_argument("--songs", help="a file, or the JSON itself")
    ap.add_argument("--sources", default=",".join(SOURCES))
    ap.add_argument("--list", action="store_true")
    a = ap.parse_args()
    globals()["SOURCES"] = tuple(a.sources.split(","))
    node = Node(a.node, os.environ.get("PM_TOKEN", ""))
    if a.songs:
        songs = json.loads(a.songs if a.songs.startswith("[") else open(a.songs).read())
    else:
        songs = pick(node)
    rows, notes = score(node, songs)
    print("\n".join(table(rows)))
    for what, (n, of) in nameless(node).items():
        print(f"nameless in {what}: {n} of {of}")
    joined = [n for n in notes if " joins " in n or " links " in n]
    times = sorted(r["ms"] for r in rows if "ms" in r)
    print(f"joined, but their names or lengths differ (look at each, a live recording may not say so): {len(joined)}")
    print(f"errors: {sum(r['errors'] for r in rows)}; song page median {times[len(times) // 2] if times else '-'} ms")
    for n in notes:
        print("  " + n)
    if a.list:
        for r in rows:
            print(json.dumps({k: sorted(v) if isinstance(v, set) else v for k, v in r.items()}, ensure_ascii=False))
    print("songs " + json.dumps(songs, ensure_ascii=False))


if __name__ == "__main__":
    sys.exit(main())
