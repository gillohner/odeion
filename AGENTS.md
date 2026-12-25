# Working on Odeion

Odeion is a self-hosted music server. The node (`odeiond`, Rust) plays local files and streaming services on
the speakers in the house; one web UI controls it in the browser and in the desktop and Android apps. With a
Pubky account, collections, bookmarks and tags are kept on the person's own homeserver.

## Read first

| For | Read |
| :-- | :-- |
| Where things are in the code | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| What the product should do and must not do | [docs/PRODUCT.md](docs/PRODUCT.md) |
| Any change to the UI | [docs/DESIGN.md](docs/DESIGN.md), [crates/pm-web/ui/README.md](crates/pm-web/ui/README.md) |
| Sign-ins, routes, fetching addresses, files with secrets | [docs/SECURITY.md](docs/SECURITY.md), [docs/access.md](docs/access.md) |
| Before you call a change done | the `verify` skill, [.agents/skills/verify/SKILL.md](.agents/skills/verify/SKILL.md) |
| Why something is the way it is | [docs/adr/](docs/adr/README.md) |

## Code map

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) lists every crate. The places changed most:

- **Web UI:** the script's parts in `crates/pm-web/ui/app/NN-*.js`, the page and its styles in
  `crates/pm-web/static/`. The parts are joined into one `app.js`: never add that file.
- **HTTP API and most features:** `crates/pm-api`. Who may call what: `crates/pm-api/src/access.rs`.
- **Zones, queue, transport:** `crates/pm-zones`. Decoding and DSP: `crates/pm-audio`. Speakers: `crates/pm-out-*`.
- **TIDAL and Qobuz, shared by the node and the phone:** `crates/pm-sources`.
- **Homeserver, Pinakes, Nexus:** `crates/pm-pubky`, `crates/pm-appdata`, `crates/pubky-music-specs`.
- **The app:** `crates/pm-desktop` (a workspace of its own), its Android code in `tools/release/android/`,
  phone mode in `crates/pm-offline/src/phone/`.
- **Page tests:** the `tools/ui-*.js` listed in `tools/ui-fixtures.list`. The others check a running node, or are helpers.

## Gates

The `verify` skill has the commands per kind of change. In short:

- Web UI: `node tools/design-lint.js`, the page tests of what you touched, and a look at the screenshots at
  phone and desktop width.
- Rust: `cargo fmt --all --check`, `cargo clippy --workspace --all-targets -- -D warnings`, the tests.
- A new test is seen failing without its fix. A test is never skipped, weakened or rerun until it is green.
- Every job of `ci` is green on the head that is merged, and of `android` when it ran.

## Conventions

- **Fix the cause.** No workaround that hides a fault, no second control that does the same job differently.
- **Reuse.** The page has one helper for busy buttons (`busy`), icons (`icon`), escaping (`esc`), messages
  (`toast`) and requests; the node has one gate for MusicBrainz and one for guarded fetches. Use them.
- **The same page runs in the browser, the apps and phone mode.** Ask what the backend offers
  (`capabilities` in `/v1/info`, `can` in `/v1/me`); don't guess from the platform.
- **Person's data stays.** A migration keeps the old data, and a file that can't be read is never
  treated as empty or written over.
- **Every wait has an end.** Requests, locks and test waits have a time limit; a failure is shown, with a
  way to try again.
- **Old names are kept on purpose** where installs, accounts and data depend on them (`pm-*`,
  `pubky.music`, `pm.token`, `to.synonym.pubkymusic`). Before you rename one, read
  [docs/branding-compatibility.md](docs/branding-compatibility.md).
- **Dependencies:** both lock files change together (`Cargo.lock`, `crates/pm-desktop/Cargo.lock`), and only
  the packages you meant to change. Actions in workflows are pinned to a commit SHA.
- **No secrets** in the code, tests, logs or messages. `tools/secret-scan.py` checks the repository.
- Comments say why, in plain words. `rustfmt.toml` sets lines of 110 characters.

## Where to write what

| What | Where |
| :-- | :-- |
| A change people notice | `docs/CHANGELOG.md`, under **Unreleased** and the day: what is different for them, in bold first, and the test that covers it |
| How a feature is used | its page in `docs/guides/`; the README stays short |
| A route, its body and answers | `docs/api.md` |
| Who may use a route | `access::ROUTES` and `docs/access.md`, together; a test compares them |
| A homeserver path or a key in the browser's storage | `docs/APP-DATA.md`; a test checks the homeserver paths |
| A new crate, or a changed boundary between crates | `docs/ARCHITECTURE.md` |
| A decision that is hard to undo | a new file in `docs/adr/`, and its line in the index |
| A rule for the product, the UI or security | one line in `docs/PRODUCT.md`, `docs/DESIGN.md` or `docs/SECURITY.md` |
| A new check or a better command | the `verify` skill |

Docs describe what the code does now, in short plain English. This repository is public: no private
addresses, machine names or personal data in code, docs, tests or pull requests.

## Pull requests

- One topic per pull request. The description says what changes for the person using it, how it was
  checked, and what is not checked.
- Report a security problem as [docs/SECURITY.md](docs/SECURITY.md#reporting-a-problem) says, never with details
  in a public issue or pull request.
