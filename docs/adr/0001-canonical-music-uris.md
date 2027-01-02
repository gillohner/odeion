# ADR 0001: Canonical music URIs are MusicBrainz and service URLs

Status: accepted (2026-10-19). Supersedes handoff §8.2's `music:` scheme.

## Context

Handoff §8.2 proposed `music:recording:mbid:<uuid>`, `music:recording:isrc:<ISRC>`,
`music:release:mbid:<uuid>` and `music:artist:mbid:<uuid>`. §12 (the Pinakes context) is
authoritative where it conflicts with §8: Pinakes reads web URLs and a few identifier schemes
and **refuses an unknown `music:` scheme**. Tags and playlist items that use it would never be
indexed, never ranked and never found by friends.

## Decision

Every social object (tag target, playlist item, review target, activity item) carries a real URL:

| Entity | URL | Notes |
| :-- | :-- | :-- |
| recording | `https://musicbrainz.org/recording/<mbid>` | preferred |
| release | `https://musicbrainz.org/release/<mbid>` | or `/release-group/<mbid>` for the album as a work |
| artist | `https://musicbrainz.org/artist/<mbid>` | |
| no MBID, ISRC known | `https://musicbrainz.org/isrc/<ISRC>` | agreed with the Pinakes owner 2026-10-19 (answers §1): read as the exact key `isrc:<ISRC>`; an ISRC naming several MusicBrainz recordings joins none by recording (`is_multi_recording`), while entries with the same valid ISRC still join each other directly |
| neither | the service's canonical track/album/artist URL | Pinakes links service URLs to the MBID; songs never join by title and artist, and identity groups never chain across entries that share no common recording or ISRC |

`pm_model::MusicUri` is the only type that produces or parses these. It rejects `music:` with a
dedicated error. Service URLs are normalized (tracking parameters dropped, locale prefixes removed)
so one recording on one service has one spelling; Nexus and Pinakes do not fold spellings.

Resolution order on the node stays as §8.2 says: MBID → ISRC → AcoustID → fuzzy, with a stored
confidence; nothing under `Confidence::PUBLISH_THRESHOLD` (0.85) is published.

## Consequences

- Clients join Pinakes cards and Nexus tags by URL, never by either side's id.
- The ISRC fallback publishes a MusicBrainz *list* page, not one recording. Once the node resolves
  the ISRC to an MBID it re-tags with the recording URL. Preference order: recording URL, then
  ISRC URL, then the service's own track URL.
- Do not trust a card's `type` to decide what is music (answers §4): detect music by parsing the
  card's `uri` with `MusicUri`. Read `isrc`, `mbid`, `also_on` when present, ignore when absent.
- Join with Nexus by URL (`uri` plus `details.aliases`), never by a Pinakes id (answers §5).
- Pinakes step 8 will type music cards (`MusicRecording`, `MusicAlbum`, `MusicGroup`) and add
  `also_on`; the node's client types carry those fields as optional today.
- Saving new tags, bookmarks, and collection items resolves service track URLs within a short wait
  in ADR order (`recording/<mbid>` when unambiguous, else `isrc/<ISRC>`, else the normalized
  service link) while keeping the ISRC privately alongside any saved MBID so MusicBrainz merges do
  not strand saved items, keeping the picked track as a collection pin (`ext.music.source`), leaving
  existing public objects untouched, and keeping music without an identifier (SoundCloud sets,
  YouTube videos, podcasts, radio) on its own link. (2026-12-30)
