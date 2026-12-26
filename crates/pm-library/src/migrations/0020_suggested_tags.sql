-- Pinakes suggested tags (`labels` from catalogue lookup, `genre` facts + `credits` from resolve).
CREATE TABLE pinakes_tag_cache (
    uri           TEXT PRIMARY KEY,
    kind          TEXT NOT NULL,          -- track | album | artist
    mbid          TEXT,
    isrcs_json    TEXT NOT NULL DEFAULT '[]',
    labels_json   TEXT NOT NULL DEFAULT '[]',
    genres_json   TEXT NOT NULL DEFAULT '[]',
    credits_json  TEXT NOT NULL DEFAULT '[]',
    status        TEXT NOT NULL,          -- ok | lookup_empty | pending | none
    fetched_at    INTEGER NOT NULL,
    next_retry_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX pinakes_tag_cache_status_retry ON pinakes_tag_cache(status, next_retry_at);
CREATE INDEX pinakes_tag_cache_mbid ON pinakes_tag_cache(mbid);

-- Inverted index of normalized suggested labels per Pinakes URI for fast search & smart collections.
CREATE TABLE pinakes_uri_tags (
    label TEXT NOT NULL,
    uri   TEXT NOT NULL REFERENCES pinakes_tag_cache(uri) ON DELETE CASCADE,
    PRIMARY KEY (label, uri)
);
CREATE INDEX pinakes_uri_tags_uri ON pinakes_uri_tags(uri);

-- Items specifically opened, played, bookmarked or tagged (service songs and library items).
-- Only these songs (plus albums and artists) ever use Pinakes resolve.
-- `who` is empty (`''`) for the node owner and non-empty for other listeners/guests so guest
-- plays never leak into owner status, search, or smart collections.
CREATE TABLE pinakes_wanted_uris (
    uri               TEXT NOT NULL,
    who               TEXT NOT NULL DEFAULT '',
    kind              TEXT NOT NULL,          -- track | album | artist
    reason            TEXT NOT NULL,          -- open | play | bookmark | tag
    mbid              TEXT,
    isrc              TEXT,
    artist_names_json TEXT NOT NULL DEFAULT '[]',
    wanted_at         INTEGER NOT NULL,
    PRIMARY KEY (uri, who)
);
CREATE INDEX pinakes_wanted_uris_wanted_at ON pinakes_wanted_uris(wanted_at DESC);
CREATE INDEX pinakes_wanted_uris_who_wanted ON pinakes_wanted_uris(who, wanted_at DESC);
CREATE INDEX pinakes_wanted_uris_isrc ON pinakes_wanted_uris(isrc);
CREATE INDEX pinakes_wanted_uris_mbid ON pinakes_wanted_uris(mbid);

-- MusicBrainz gate cache mapping service-song ISRCs to MusicBrainz recording & artist IDs
-- (`isrc/{isrc}?inc=artists`) so catalogue lookups work even where Pinakes ignores raw ISRCs.
CREATE TABLE pinakes_isrc_mb (
    isrc              TEXT PRIMARY KEY,
    recording_mbid    TEXT,
    artist_mbids_json TEXT NOT NULL DEFAULT '[]',
    artist_names_json TEXT NOT NULL DEFAULT '[]',
    checked_at        INTEGER NOT NULL,
    next_retry_at     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX pinakes_isrc_mb_rec ON pinakes_isrc_mb(recording_mbid);
CREATE INDEX pinakes_isrc_mb_retry ON pinakes_isrc_mb(next_retry_at);

-- Normalized ISRC -> artist MBID join table for indexed bulk lookup planning & search.
CREATE TABLE pinakes_isrc_artists (
    isrc        TEXT NOT NULL,
    artist_mbid TEXT NOT NULL,
    PRIMARY KEY (isrc, artist_mbid)
);
CREATE INDEX pinakes_isrc_artists_mbid ON pinakes_isrc_artists(artist_mbid);

-- Missing indexes needed by 20k-song suggested tag planning, search, and status queries.
CREATE INDEX IF NOT EXISTS albums_release_group_mbid ON albums(release_group_mbid);
CREATE INDEX IF NOT EXISTS mb_matches_kind_mbid ON mb_matches(kind, mbid);
CREATE INDEX IF NOT EXISTS bookmarks_uri_deleted ON bookmarks(uri, deleted);
CREATE INDEX IF NOT EXISTS tracks_isrc_upper ON tracks(UPPER(TRIM(isrc))) WHERE isrc IS NOT NULL;
