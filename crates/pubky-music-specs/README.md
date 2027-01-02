# pubky-music-specs

Music on Pubky, on top of the v1 social objects ([pubky-social-specs]). Tags, bookmarks, comments
and playlists are the shared social objects on canonical music URLs; this crate adds only what is
musical: its own post kinds under `/{pub,priv}/music/v1/posts/{id}/{editId}.json`, and the
`ext.music` hints on a playlist's items. The path decides who sees a post: `/priv/` or `/pub/`.

Every music post `embed`s the music it is about and has no `parent`. Times (`*_at`) are Unix
microseconds; durations (`*_ms`) are milliseconds. Unknown members are kept on a rewrite.

| Kind | Content |
| --- | --- |
| `review` | `{rating: 1–10, text?}` |
| `listen` | one play: `{played_at, duration_ms?, source?}` |

The `session` and `listening` kinds of the earlier drafts are dropped: an old one reads as an
unknown kind. Sharing what you listen to is a plain social post (a v1 note) with the song as its
`embed`, which any Pubky app shows and indexes like any post.

## Song addresses

New public tags, bookmarks, collection items, and `music` post `embed`s use one shared song address
when known within a short lookup wait, in this order:

1. `https://musicbrainz.org/recording/<mbid>` — when the recording MBID is unambiguous (a single
   MusicBrainz recording for the track or its ISRC). Keep the ISRC privately alongside the MBID so a
   recording merge or MBID change in MusicBrainz does not strand saved items.
2. `https://musicbrainz.org/isrc/<ISRC>` — when the ISRC is known and MusicBrainz has zero
   recordings, multiple recordings (never pick one arbitrarily and never chain across recordings),
   or did not answer in time.
3. The normalized service URL — when no ISRC or recording MBID is available (tracks without an ISRC,
   service offline/timeout) or for music without identifiers (SoundCloud sets/uploads, YouTube
   videos, podcasts, radio streams).

Existing public objects are never rewritten or deleted when resolving newer items.

In collections, when a streaming track is saved under its canonical MusicBrainz or ISRC address, keep
the picked version on the item using the existing `ext.music.source` field (`{ "service": ..., "uri": ... }`).
Public social objects that have no per-item metadata field (tags, bookmarks) carry no Odeion-only
cover, album, or version fields; apps keep picked version metadata and ISRC-next-to-MBID mappings in
their private local cache.

## Feeds

A music feed is a saved query for music, at `/{priv,pub}/music/v1/feeds/{id}.json`, modelled on
the social v1 feed. It is not a post: it embeds no music.

| Field | |
| --- | --- |
| `name`, `icon?`, `created_at` | as on a social feed (1–100 characters; a Lucide icon name; Unix µs) |
| `feed.tags`, `feed.match` | 1–5 canonical tags (folded, unique, sorted) or `null`; `any` (default) or `all` of them |
| `feed.reach` | whose tags count: the social feed's `me`, `following`, `followers`, `friends`, `wot`, `all` |
| `feed.sort` | `recent`, `popularity`, `random` |
| `feed.content` | `songs`, `albums`, `artists`, `playlists`, `sessions` |
| `feed.layout` | the social feed's layouts |
| `feed.rules` | up to 50 `{field, op, value, to?}`: `genre`, `artist`, `album`, `year`, `format`, `tag`, `plays`, `last_played`, `bookmarked`; `is`, `contains`, `between`, `at_least`, `at_most`, `within_days`, `not_within_days` |
| `feed.rules_match` | `any` when an item meets any of the rules; left out (the default) when it meets all of them |
| `feed.leave_out` | `artists`, `genres`, `uris` (canonical), `played_within_days` |
| `feed.limit` | `songs` (1–1000) and/or `minutes` (1–1440) |
| `feed.seeds` | up to 500 canonical URIs to start from |

Unlike the social feed, its id is a timestamp id, not a hash of the config: a music feed is edited
in place (a smart playlist's rules change). It is private by default; the public copy is the same
bytes at the `/pub/` path. A reader keeps a value it doesn't know (a later reach, sort or rule field)
and leaves that part out; `MusicFeed::validate(id, strict: true)` is what a writer checks.

## Test vectors

`tests/vectors/feed-v1.json` holds music feeds and `tests/vectors/song-identity-v1.json` holds
canonical song address and `ext.music.source` version-pin vectors. `cargo test -p pubky-music-specs`
checks this crate against them; another implementation can check itself the same way.

[pubky-social-specs]: https://github.com/pubky/pubky-social-specs
