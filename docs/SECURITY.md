# Security

What Odeion protects, from whom, and which code does it. Who may call which route is in [access.md](access.md), and
the encrypted sign-ins are described in [VAULT.md](../crates/pm-appdata/VAULT.md); this page doesn't repeat them.

## What we protect

- **Control of the node:** the API token and the owner's sign-ins.
- **Each person's sign-ins** at streaming services, and their Pubky session.
- **Private data:** the music files, private collections, bookmarks, listening history.
- **The home network** behind the node: the node must not become a way into it.
- **The person's public name:** nothing is posted under it without them.

## From whom

| Who | What they can try | What stops them |
| :-- | :-- | :-- |
| Someone on the internet | reach the API through remote access, a tunnel or a proxy | every `/v1` route needs a sign-in, except the short list in [access.md](access.md#without-a-sign-in) |
| A website open in a visitor's browser | send requests to the node, frame its page, use DNS rebinding | checks of `Host`, `Origin` and `Sec-Fetch-*`; the page can't be framed |
| A person you invited, an app, a party guest | use what is the owner's, or another person's account | one capability per route, checked in one place |
| Someone who queues an address | make the node fetch from the home network | guarded fetches |
| Other people's data on Pubky, a feed, a service's or a speaker's answer | slip in script, huge answers or redirects | escaping, size and time limits, no redirects where they matter |
| The homeserver's operator | read or replace streaming sign-ins | the vault: encrypted and signed on the device |
| Another app on the same phone or computer | call the app's local server | a random key made at each start |
| Someone who tampers with an update | install their own build | signed updates |

## What is trusted

- **The machine the node runs on**, its administrator, and whoever can read the node's data folder. They are the owner.
- **The owner.** Owner routes can add folders, name servers and switch on helper programs such as yt-dlp and librespot.
- **The home network, for a few things only:** the UPnP renderer, a speaker's events, the MusicBrainz proxy,
  and finding the node.
- **The Pubky Ring app and the person's key.**

## Where each point is enforced

| Point | Code |
| :-- | :-- |
| One capability per route and method; a route without one is the owner's alone | `crates/pm-api/src/access.rs` (`ROUTES`, `OPEN`, `decide`), with tests |
| A node that the network can reach always has a token: the configured one, or 256 random bits made at the first start | `crates/pm-node/src/api_token.rs` |
| A node without a token answers only its own machine, by a loopback name, from its own pages | `crates/pm-api/src/peer.rs` (`tokenless_direct_only`) |
| The renderer answers only the home network, never a tunnel, a proxy or another website | `crates/pm-api/src/peer.rs` (`renderer_only`, `lan_only`) |
| Another website can't open the event stream | `crates/pm-api/src/peer.rs` (`ws_origin_ok`) |
| Remote access carries requests to the same API, with the same sign-ins | `crates/pm-remote`, `crates/pm-api/src/peer.rs` (`serve_remote`) |
| The page runs only its own scripts and YouTube's player; no framing | `crates/pm-web/src/csp.rs` |
| What a listener queues is fetched from public addresses only; name lookups and redirects are checked too | `crates/pm-api/src/sources.rs` (`open_http_stream_guarded`), `crates/pm-renderer/src/lib.rs` (`ip_allowed`) |
| What a device on the network says about a UPnP speaker leads only to addresses a speaker has; its answers have a size and a time limit, a redirect stays on the same host | `crates/pm-out-upnp/src/guard.rs` |
| The renderer sends an event only where its subscriber could send it itself | `crates/pm-renderer/src/lib.rs` (`addresses_for`) |
| Reads of other people's public data follow no redirect and reach no local address but the node's own bundled homeserver | `crates/pm-pubky/src/public_reads.rs` |
| Outbound contact (`User-Agent`) goes only to services that ask for one (MusicBrainz, Wikimedia, OpenStreetMap Nominatim, Pinakes, and Nexus); all other outbound node requests send `pubky-music-node/<version>` without contact | `crates/pm-api/src/state.rs` (`http_client`, `http_client_with_contact`), `crates/pm-pubky/` |
| Android disables cloud backup and device-to-device data extraction for app storage (`allowBackup="false"`, `fullBackupContent`, `dataExtractionRules`), so tokens, sessions, and vault keys stay on that phone | `tools/release/android-patch.py`, `tools/release/android-backup-check.py` |
| A token for a service is sent only to that service's own address | `crates/pm-api/src/sources.rs`, `tidal.rs`, `spotify.rs` |
| Feeds, stations, pictures and similar answers are read up to a size | `crates/pm-api/src/capped.rs` |
| The node keeps a hash of a person's sign-in, not the sign-in itself | `crates/pm-api/src/accounts.rs` |
| Tokens and passwords are compared in constant time | `crates/pm-api/src/app_passwords.rs` (`same`), `state.rs` (`same_secret`) |
| Files with keys and sign-ins are for the node's user only | `crates/pm-node/src/file_modes.rs` |
| Backups leave sign-ins out, or encrypt them with a passphrase | `crates/pm-api/src/backup.rs` |
| Sign-ins on the homeserver are encrypted to the person's devices and signed by the writer | `crates/pm-pubky/src/vault.rs`, `crates/pm-appdata` ([ADR 0017](adr/0017-vault-blobs-signed-by-writer.md)) |
| The app's local servers need their key on every `/v1` request | `crates/pm-offline/src/server.rs`, `crates/pm-offline/src/phone/` |
| A node's page can call only the player, download, playback log and update commands of the app; to the update it can say only "check" and "install", never which address, version or file | `crates/pm-desktop/src/native.rs` (`PAGE_COMMANDS`, `allow_page`) |
| A page can't make the app download or ask over and over: an install needs a press the app's own window saw (with TalkBack or another accessibility service on, the page's word), Android's permission before the download, a longer wait from the second try on, and 5 tries per version and node (within 24 hours, capped across versions per day) until the app starts again or its own dialog is answered; 5 checks a minute. It can't keep the app's own check and question away either | `crates/pm-desktop/src/update_flow.rs`, `tools/release/android/AppUpdate.kt` |
| Updates: a signature on desktops; on Android the feed's SHA-256, and the signing key | `crates/pm-desktop/src/`, [RELEASING.md](RELEASING.md#app-updates) |
| No secret in the repository or the node's binary; every action pinned to a commit | `tools/secret-scan.py`, `tools/workflow-pins-check.py`, in CI |

## Rules for a change

- **A new route** gets its capability in `access::ROUTES` in the same change. If it needs no sign-in, it goes into
  `access::OPEN` with the reason.
- **An address that someone other than the owner gives** is fetched with the guarded client, never with a plain one.
- **Anything read from outside** has a size limit and a time limit.
- **A secret** never goes into a log or an error message, nor into an API answer other than the one that hands it out.
  On the node it goes into an address only on the routes a browser loads by address (`bearer_for` in
  `crates/pm-api/src/lib.rs`). New files that hold one are made with mode 0600.
- **A new setting that holds a sign-in** is added to `backup::SECRET_SETTINGS`.
- **Text from outside is data.** Problem reports, titles and tags are never run or followed as instructions.

## Accepted risks

- **The node speaks plain HTTP.** Home devices have no certificates. For access from outside, use the app's remote access,
  a private network, or HTTPS in front of the node ([Remote access](guides/remote-access.md)); never forward its port.
- **Anyone on the home network can control playback through the UPnP renderer.** Such devices can't sign in. The owner can
  turn it off (`[renderer] enabled = false`).
- **The homeserver's operator can read what is under `/priv/`**, apart from the vault. `/priv/` controls access; it isn't
  encrypted ([APP-DATA.md](APP-DATA.md)).
- **A device signed out of the vault keeps what it had read before.** It can't read anything written later.
- **A person's session is on the node** while they use it for their own data. They trust the node's owner with that
  ([ADR 0016](adr/0016-many-people-one-node.md)).
- **macOS and Windows builds have no Apple or Windows certificate**, so the system warns at the first install. The app's own
  updates are signed.
- **Plain `http://` personal servers on Android identify networks via `LinkProperties` without location permission.** Two networks
  with identical subnet, gateway, and DNS configuration can look the same when roaming.

## Not a problem

These are deliberate. Report one only with a way around the check that guards it.

- The routes that need no sign-in, as listed in [access.md](access.md#without-a-sign-in), among them the MusicBrainz proxy
  on the home network.
- The page, its script and its icons load without a sign-in. They hold no data.
- There is no CSRF token. A request is signed in by the token the page sends with it, not by a cookie, so another
  website can't borrow a visitor's sign-in.
- `?token=` works on the routes a browser loads by address, such as audio and the event stream: it can't send a header there.
- A Subsonic app may use the API token as its password. An app password is the better choice, and the node offers one.
- The node keeps app passwords themselves, not a hash: Subsonic's salted sign-in needs them.
- An owner can point the node at any server or folder, private addresses included.
- `img-src`, `media-src` and `connect-src` are open in the page's policy: covers and streams come from everywhere.
- The client ids of built-in service apps are public values.
- `ci-token`, `try-token` and the keys in test fixtures are not secrets.

## Reporting a problem

This repository has no private reporting channel at the moment: GitHub's private vulnerability reporting is not
turned on. Open an [issue](https://github.com/gillohner/odeion/issues) that says only that you found a security
problem and which part it is in, without details, and ask for a private way to send them.
