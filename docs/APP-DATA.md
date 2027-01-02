# Odeion's own data on a homeserver

Two layers, two namespaces (STEWARD-SPEC-SPLIT.md):

- **The music spec** (`crates/pubky-music-specs`, later its own repository): objects any app can read and
  write, under `/pub/music/v1/` and `/priv/music/v1/`, plus the shared social objects (`/pub|priv/social/v1/`).
  It knows nothing about this app.
- **Odeion's app data** (`crates/pm-appdata`, this page): what only this app and its node use, under
  `/priv/pubky.music/`. Every path is a constant in `pm_appdata::paths`. A test fails if one is missing
  here. (`/pub/pubky.music/tags/` is the one public path, from before tags moved to social v1; the
  node only reads and empties it.)

## App paths

| Path | Who writes it | Format | Version |
| :-- | :-- | :-- | :-- |
| `/priv/pubky.music/` | the person's Odeion clients | the app's private folder | — |
| `/priv/pubky.music/node.json` | the node | the node record (ADR 0008): `{name, api_url, version, updated_at, iroh?, bundled_homeserver?}`, so the person's own devices find their node. `bundled_homeserver` is the public key of the homeserver installed with the node, when it has one: phone mode keeps added songs on the homeserver by default only when it is the person's own; never a token (each device signs in to the node itself) | unversioned; readers ignore unknown members |
| `/priv/pubky.music/settings.json` | the node, after every sync and change | the settings backup: `{version, saved_at, node, contact, folders, settings: {key: value}}`, restored after one Ring sign-in on a new or reinstalled node. Never a sign-in or a token: it is plain JSON, and sign-ins travel in the vault or the encrypted backup file | `version: 1` |
| `/priv/pubky.music/prefs.json` | every node the person uses (`PUT /v1/me/prefs`, owner smart collections), listeners (`PREFS_CAPABILITY`: Home and Discover layouts, appearance, and smart collections), and phone mode | "You" in Settings + `smart_collections`: `{version, updated_at, home_layout?, discover_layout?, quality?, appearance?, smart_collections?}`; layout/quality use newest `updated_at`; `smart_collections.<id>` uses newest per-collection `updated_at` (`deleted_at` tombstones beat non-post-dating copies) | `version: 1` |
| `/priv/pubky.music/home.json` | phone mode | `{version, id}` (a timestamp id written once both Bookmarks and tags listings are whole, or taken from an existing file after bringing things together): lets phone mode tell a homeserver it already knows apart from an emptied or new one; the node does not use it | `version: 1` |
| `/priv/pubky.music/files/` | the node (uploads, copies, imports), phone mode (songs added on the phone and songs downloaded there from TIDAL, Qobuz, Internet Archive, Podcasts, and your own servers, with Keep added songs on my homeserver on) and the person | the person's own music files, any audio format; the node names them `<16 hex digits of the BLAKE3 hash>-<name>` | — |
| `/priv/pubky.music/files/.pubky-music-layout-check` | the node, once | an empty probe that shows how the homeserver lays out its files | — |
| `/priv/pubky.music/vault/` | every Odeion client the person authorised | the sources vault: streaming sign-ins encrypted to each device (`crates/pm-appdata/VAULT.md`). Phone mode is one of those devices ("Odeion on this phone", device `android`, ADR 0018) and writes sign-ins in the node's form | the index and the sign-ins carry `version: 1` |
| `/priv/pubky.music/vault/index.json` | the same clients | the vault's device list, every entry with a grant proof (VAULT.md) | `version: 1` |
| `/priv/pubky.music/vault/<service>.json` | the same clients | one sign-in's envelope (VAULT.md) | `version: 1` |
| `/priv/pubky.music/vault/<service>.lease.json` | the same clients | a refresh lease, only on homeservers without locks (VAULT.md) | — |
| `/pub/pubky.music/tags/` | the node, from 2026-10-21 to 2026-10-26; nothing new since | music tags as `PubkyAppTag`s; the sync moves them to `/pub/social/v1/tags/` once and reads them until then (below) | pubky-app-specs tag |

Everything under `/priv/` is readable by the homeserver's operator. The vault is therefore encrypted on the
device. The rest is the person's own data, as [ADR 0016](adr/0016-many-people-one-node.md) says.

### Where tags went
A tag is a social object (ADR 0014), and since 2026-10-26 the node writes it where social v1 puts it:
`/pub/social/v1/tags/<id>.json`. Upstream Nexus #1165 indexes a tag there on an external URL (a
MusicBrainz URL) as a resource tag, and stops indexing `/pub/<app>/tags/`. From 2026-10-21 the node kept
tags at `/pub/pubky.music/tags/`, because the Nexus of the time indexed tags on external links only in an
app's own namespace. The sync moves them once (the `pubky.tags_social_v1` setting) and reads both
folders until then. Nothing else social is kept in app data.

## What the app writes outside its namespace (the specs' paths)

| Path | Objects | Spec |
| :-- | :-- | :-- |
| `/pub|priv/music/v1/posts/` | music `review` and `listen` (under the root the listen history setting picks) | pubky-music-specs |
| `/pub|priv/social/v1/posts/` | collections as `collection` posts with `ext.music` hints: always the private draft, and the published copy under `/pub/` while public | pubky-social-specs, pubky-music-specs `ext` |
| `/priv/social/v1/bookmarks/` | bookmarks of music URLs and of public posts (someone's collection) | pubky-social-specs |
| `/pub/social/v1/tags/` | tags on music URLs | pubky-social-specs |
| `/pub/social/v1/follows/` | follows | pubky-social-specs |
| `/pub/pubky.app/follows/` | follows again, the older form, until Nexus indexes v1 follows | pubky-app-specs |
| `/priv/pubky.app/`, `/pub/pubky.app/` | older objects from before ADR 0014, read for the one-time move | pubky-app-specs |

## What the node asks Ring for
The node's sign-in requests `/priv/pubky.music/vault/:rw` (named on its own: VAULT.md trusts no wider
grant) and the other parts of the private folder it uses (`node.json`, `settings.json`, `prefs.json`,
`files/`), never `/priv/pubky.music/` itself: pubky's canonical form drops a capability that a broader one
covers, so asking for the folder could lose the vault. Sessions approved before with the whole folder
still cover every part. It also asks for `/pub/pubky.music/:rw`, to move the older tags out of it, and for the
social and music folders (`/pub|priv/social/v1/:rw`, `/pub|priv/music/v1/:rw`), and `/priv/pubky.app/:rw`
and `/pub/pubky.app/:rw` for the move from older objects (`pm_pubky::homeserver::LOGIN_CAPABILITIES`). The
desktop app asks Ring only for `/priv/pubky.music/:r`, to read the node record and find the person's node.
Phone mode (the Android app without a node, ADR 0018) asks for `/priv/pubky.music/vault/:rw`,
`/priv/pubky.music/prefs.json:rw` (which also carries `smart_collections`), `/priv/pubky.music/home.json:rw`,
`/priv/pubky.music/files/:rw`, `/priv/pubky.music/node.json:r`,
`/priv/pubky.music/settings.json:r` (for the listen history setting), the social
and music folders (`/pub|priv/social/v1/:rw`, `/pub|priv/music/v1/:rw`), and ONLY `/pub/pubky.app/follows/:rw`
so follows made on a phone are indexed by today's Nexus without asking for all of `/pub/pubky.app/` (`pm_pubky::homeserver::PHONE_CAPABILITIES`).
Listeners with a personal homeserver grant request `/priv/social/v1/bookmarks/:rw`,
`/priv/social/v1/posts/:rw`, `/pub/social/v1/posts/:rw`, `/pub/social/v1/tags/:rw`,
`/priv/pubky.music/prefs.json:rw`, `/priv/music/v1/posts/:rw`, and `/pub/music/v1/posts/:rw`
(`personal::PERSONAL_CAPABILITIES`); older grants stay valid for the folders they cover and
ask Ring again only when tagging, using smart collections or preferences, or syncing listen posts.

## Settings groups
Settings is in four groups, the same in the app, the API and this page (`GET /v1/node` lists them):
- **You** (saved on the person's homeserver, follows them): `/priv/pubky.music/prefs.json` (Home and Discover layouts,
  quality, appearance) and the sources vault (`/priv/pubky.music/vault/`).
- **This device** (only on that device, never on the node or the homeserver): in the web app's
  localStorage `pm.theme`, `pm.layout`, `pm.dense`, `pm.sidebar`, `pm.zone`, `pm.repeat`, `pm.shuffle`,
  `pm.homeCounts`, `pm.eqOn.<zone>`, `pm.list.<kind>`, `pm.browserQueue`,
  `pm.browserAt`, `pm.setupHidden`, `pm.svclib.<service>.<person>` and `pm.svchome.<row>.<person>` (the last
  answer of Library's "Your TIDAL/Qobuz" and of Home's rows from your services, drawn first; removed at logout),
  `pm.searches.<person>` (Search's Recent: the last 10 searches and results opened; removed at logout and when
  another person logs in, never sent anywhere), `pm.searchesOff` (Remember searches switched off),
  and `pm.token` (the device's API token: a credential, never in a backup);
  in the apps, the offline store (`pm-offline`), the desktop app's `node.json`, pending sign-outs folder `pending-signouts/` (each moved `node.json` until confirmed or dismissed), and pending origin-wipe list `left-origins.json`, and Android's USB DAC choice.
  Phone mode keeps `phone.json` (whose phone mode it is) and `phone-account.json` (last-left account offered on the connect screen without auto-opening phone mode) in the app's config folder, and one folder per
  person in the app's own storage, `phone/<pubky>/`: `pubky-session` (the Ring session), `sign-ins.json`
  (streaming sign-ins, local trusted-network hashes and account lineage tokens in `media_server.*` that never sync, and the `phone.files_on_homeserver` choice; both files readable only by the app; Android disables cloud backup and device transfer for the app's storage, so on a new phone you sign in again),
  `data.json` (Bookmarks as last known and the writes still to make), `isrc-cache.json` (permanent per-link and per-phone-song ISRC, recording-count, `mbid_isrcs` ISRC-by-MBID map, ambiguity, empty-result TTL markers, and canonical identity/version-metadata cache; independent of suggested tags), `play-history.json` (private local play history for Home › Recently played; never synced and cleared with the phone's storage), `vault/` (the vault key, the vault
  client's records and `synced.json`, hashes of what the last sync saw), `music/` (added songs and songs
  downloaded from TIDAL, Qobuz, Internet Archive, Podcasts, and your own servers, `songs.json`, `covers/`) and `port` (the port phone mode serves the page on, kept so the page keeps its
  origin) and `files.json` (which songs in `music/`, added or downloaded, were copied to the
  homeserver, by content hash, and which it refused). Songs being played on the phone are cached in the app's cache folder,
  `phone/<pubky>-streams/`, the last three (at most 1 GiB each).
- **This node** (admin): node settings in the node's database, backed up to `settings.json` above (service
  apps: `GET /v1/node/apps`), plus cached per-link identity lookups (`isrc.of.link.*`, `mbid.of.link.*`, `id.ambig.link.*`, `id.no_isrc_at.*`, `id.mb_empty_at.*`, `meta.of.link.*`, `mb.isrc.recs.*`, `mb.rec.isrcs.*`). Not in `settings.json`: `shuffle.skips` (how often each song was skipped by
  hand, the 5000 most skipped, for shuffle), `smart_collections.owner` (the owner's `prefs.json`
  smart-collection replication state and tombstones), and each listener's node-local state (`person.<z32>.smart`, `person.<z32>.play_history` capped at 200 plays, `person.<z32>.listens` sync state and pending listen posts, `person.<z32>.home.location`, and `person.<z32>.prefs_pending`; deleted when removed from People); they stay in the node's
  database/encrypted backup file. Songs downloaded from TIDAL and Qobuz are files in the node's data folder,
  `service-downloads/<Artist>/<Album>/`, a library folder of their own.
- **This homeserver** (admin, only with a bundled one): the bundled homeserver's own config, through
  `/v1/homeserver/bundled/*`; nothing on the person's homeserver.
