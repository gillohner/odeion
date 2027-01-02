---
name: verify
description: "Use before calling a change done. How to prove a change works in Odeion: the commands per kind of change (web UI, Rust, app and Android, deploy files, docs), what a pass looks like, and what it does not prove."
---

# Verify a change

Start with the cheapest check that can fail, and stop at the first red one. Every command runs from the
repository's root unless it says otherwise. Times are rough, from a shared Linux machine; a first Rust
build takes longer than the later ones.

Three rules for every change:

1. **A new test must be seen failing without the fix.** How: [below](#see-the-new-test-fail).
2. **Look at the screen.** For anything visible, open the screenshot and look at it. A green script only
   checks what it was told to check.
3. **Say what you did not check.** A real speaker, phone, DAC, streaming account or iPhone is not covered
   by anything here.

## Which checks

| You changed | Run, in this order |
| :-- | :-- |
| `crates/pm-web/ui/app/`, `crates/pm-web/static/` | [Web UI](#web-ui), then [the real node](#the-real-node-in-a-browser) |
| Rust in the workspace | [Rust](#rust); [the real node](#the-real-node-in-a-browser) when a person can see the change |
| A `/v1` route, or who may use it | [Rust](#rust), with the access test, and `docs/access.md` |
| A path on the homeserver | [Rust](#rust), with `cargo test -p pm-appdata`, and `docs/APP-DATA.md` |
| `crates/pm-desktop`, `tools/release/android/`, `tools/android-*.py` | [App and Android](#app-and-android) |
| `deploy/`, `Dockerfile`, compose files, systemd units | [Deploy files](#deploy-files) |
| `.github/workflows/` | [Workflows](#workflows) |
| Only Markdown | [Docs](#docs) |

The page is the same in the browser and in the apps, so a web UI change can break the Android app. The
`android` workflow runs for it on the pull request: read its result too.

## Web UI

No build and no node are needed for the first two steps.

**1. Static checks, about 10 s together** (CI job `web-ui`):

```sh
node tools/design-lint.js        # button classes, icons, tokens, Odeion's words, no CSS for ids the page never draws
node tools/palette-contrast.js   # every colour pair at WCAG AA, both themes
node tools/tag-colour-check.js   # tag colours are pubky.app's
node tools/pwa-check.js          # manifest, icons, routes, the worker's lists
node tools/ui-src.js > /tmp/app.js && node --check /tmp/app.js   # the joined script parses
```

Pass: exit code 0; `design lint: ok`, `palette: … pairs at AA`, `tag colours ok`, `pwa check: ok`.
Not proven: that anything works.

**2. Page tests, seconds each, a few over a minute** (CI job `ui-fixtures`). Each `tools/ui-<name>.js` runs the page's
real files in Chromium against made-up answers. Set up Playwright once, outside the repository:

```sh
mkdir -p /tmp/pw && cd /tmp/pw && npm init -y && npm install playwright@1.49.1 && npx playwright install chromium
```

Run the pages that cover what you changed, from that folder. `<repo>` is your checkout:

```sh
cd /tmp/pw && node <repo>/tools/ui-fixtures-run.js --shots /tmp/shots ui-song-heart.js
```

Pass: `1 of 1 pages passed`. The screenshots are in `/tmp/shots/<folder>/`: open them. To find the pages
for a control, search `tools/ui-*.js` for its id or its label; each file says at its top what it checks.
Leave the full run to CI: three runners need about half an hour each.
Not proven: that a real node answers as the fixture does.

A new page test goes in `tools/ui-<name>.js` with a line at the end of `tools/ui-fixtures.list`; CI
refuses a page that uses the fixtures and is not listed. Give every wait a time limit.

**3. The tests that read the page's files** (CI job `pages`): seconds, after a first build of about 10 min.

```sh
cargo test -p pm-web
cargo test -p pm-api --test pages
```

**4. Safari's engine**, for playback, sign-in or layout that iPhones use (CI job `ui-webkit`):

```sh
cd /tmp/pw && npx playwright install --with-deps webkit && node <repo>/tools/ui-webkit-ci.js --engine webkit
```

Not proven: Safari on a real iPhone.

## Rust

```sh
cargo fmt --all --check                      # 6 s
cargo test -p <crate> <name>                 # the tests of what you changed
cargo clippy -p <crate> --all-targets -- -D warnings
```

Then the whole workspace, as the CI job `check` runs it (about 20 min there):

```sh
cargo clippy --workspace --all-targets -- -D warnings
cargo nextest run --workspace --profile ci
cargo test --workspace --doc
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps
```

Pass: exit code 0 and no warnings. `nextest` runs each test in its own process and `cargo test` runs a
crate's tests in one, so a test that shares a static can pass in one and fail in the other.

Two documents are part of the tests:

- `cargo test -p pm-api access::` fails when a route has no capability, or when `docs/access.md` and the
  access table differ.
- `cargo test -p pm-appdata` fails when a homeserver path is missing in `docs/APP-DATA.md`.

ALSA code compiles only with its feature and `libasound2-dev` (CI job `check`):
`cargo clippy -p pm-node -p pm-out-local -p pm-endpoint --all-targets --features alsa -- -D warnings`.

Not proven: sign-in with a real homeserver (tests that need Docker skip without it; the CI job `bundle`
runs them), real speakers, real streaming services. **The tests of sync, tags, sharing and
follows against a homeserver skip without `PM_TESTNET=1` and still read as passed**, in CI too. For a change
there, start a local testnet and run them, as the top of `crates/pm-api/tests/testnet_sync.rs` says. Other
tests ask for it too: search for `PM_TESTNET`.

## The real node in a browser

A debug node on the audio fixtures, on this machine only, with no real accounts:

```sh
cargo build -p pm-node
T=$(mktemp -d) && mkdir "$T/data" "$T/music" && cp crates/pm-audio/tests/fixtures/*.flac "$T/music/"
cat > "$T/node.toml" <<EOF
data_dir = "$T/data"
[library]
folders = ["$T/music"]
[api]
listen = "127.0.0.1:17788"
token = "try-token"
announce = false
[outputs]
upnp = false
cast = false
airplay = false
bluos = false
slimproto_port = 0
[remote]
enabled = false
EOF
PM_DEV_OUTPUTS=1 ./target/debug/pm-node -c "$T/node.toml" serve > "$T/node.log" 2>&1 &
curl -s --retry 30 --retry-connrefused --retry-delay 1 -H 'Authorization: Bearer try-token' http://127.0.0.1:17788/v1/info
```

Open `http://127.0.0.1:17788/tracks` and log in with the token, or take a screenshot and look at it:

```sh
cd /tmp/pw && cat > shot.js <<'EOF'
const { chromium } = require('playwright');
(async () => {
  const [url, file, width] = process.argv.slice(2);
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: Number(width), height: 900 } });
  await p.addInitScript(() => localStorage.setItem('pm.token', 'try-token'));
  await p.goto(url); await p.waitForTimeout(2000);
  await p.screenshot({ path: file }); await b.close();
})();
EOF
node shot.js http://127.0.0.1:17788/tracks /tmp/desktop.png 1280
node shot.js http://127.0.0.1:17788/tracks /tmp/phone.png 390
```

Check both layouts: phone is under 600 px, desktop from 600 px. The page's files are compiled in, so
build again after a UI change.

Scripts that check the whole page against this node:

```sh
cd /tmp/pw
node <repo>/tools/ui-playback.js try-token http://127.0.0.1:17788   # a FLAC plays in the browser
node <repo>/tools/ui-overlap.js try-token http://127.0.0.1:17788    # nothing overlaps or runs off the screen
node <repo>/tools/ui-a11y.js try-token http://127.0.0.1:17788       # names, focus, contrast, 375 px
node <repo>/tools/ui-controls.js try-token http://127.0.0.1:17788   # every button does something
```

`ui-playback.js` takes seconds, `ui-a11y.js` about 4 min, and `ui-overlap.js` and `ui-controls.js` longer: the CI
jobs `ui-screens` and `ui-controls` run them all. Never point `ui-controls.js` at a node whose data you want to
keep: it presses nearly everything. Stop the node when you are done (`kill %1`).

Not proven: speakers, services, a large library (the CI job `speed` has 5,000 songs).

## App and Android

The desktop app is a workspace of its own and needs WebKitGTK ([its README](../../../crates/pm-desktop/README.md)).
CI job `desktop`:

```sh
cd crates/pm-desktop && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked
```

A version or dependency change must update both lock files: `Cargo.lock` and `crates/pm-desktop/Cargo.lock`.

The Android checks need an emulator with KVM. Without one, run what works anywhere (under a minute) and
leave the rest to the `android` workflow:

```sh
python3 -I tools/android-endpoint.py --self-test
python3 -I tools/android-endpoint-test.py
python3 -I tools/android-native-pages-test.py
python3 -I tools/android-phone-mode.py --self-test
```

`python3 -I tools/android-ui-tour-test.py` needs `tesseract-ocr` as well.

The workflow installs the app on an emulator and drives it: the phone as a zone, background playback,
the update, phone mode, Ring sign-in. On a pull request it runs only the checks the change touches, on
one or two Android versions; main runs more. For the full set on a branch:
`gh workflow run android.yml --ref <branch> -f full=true`. When a job fails, open the screenshots in its
artifact before you read the log.

Not proven: Bluetooth, a USB DAC, battery behaviour, a real phone.

## Deploy files

Under a minute together (CI jobs `branding` and `deploy-docs`); `bundle-settings-check.py` and
`compose-check.py` need `docker compose`, `units-check.py` uses `systemd-analyze`:

```sh
python3 -I tools/branding-check.py --self-test
python3 -I tools/bundle-settings-check.py
python3 -I tools/compose-check.py
python3 -I tools/units-check.py
python3 -I tools/truenas-check.py deploy/truenas/docker-compose.yaml
```

Pass: `0 problem(s)`, and `… paths to edit, as it says` from the last one. Not proven: that the containers start. The CI jobs `docker` and `bundle` build the
image, start the bundle, and back it up and restore it.

## Workflows

```sh
python3 -I tools/workflow-pins-check.py   # every action pinned to a commit SHA
```

Then run the workflow by hand on your branch: `gh workflow run <file> --ref <branch>`. A manual run of
`release.yml` builds everything and publishes nothing.

## Docs

Seconds. No build, except for the two documents the tests read
(`docs/access.md`, `docs/APP-DATA.md`; see [Rust](#rust)):

```sh
tools/release/node-docs.sh /tmp/archive && python3 -I tools/release/node-docs-check.py /tmp/archive
python3 -I tools/console-links.py
python3 -I tools/branding-check.py --self-test
python3 -I tools/secret-scan.py
```

Pass: `0 broken`, `no developer-console links outside Advanced`, `0 problem(s)`, `no secrets in …`.
`node-docs-check.py` covers the README, `docs/deploy.md` and `docs/guides/` only. Follow any other link
you add yourself.

## See the new test fail

- **Page test:** give it a checkout without your fix. The first argument is the tree whose page it runs:

  ```sh
  git worktree add --detach /tmp/before origin/main
  cd /tmp/pw && node <repo>/tools/ui-<name>.js /tmp/before /tmp/shots-before   # must fail
  git -C <repo> worktree remove /tmp/before
  ```

- **Rust test:** undo the fix but keep the test, run the test alone with
  `cargo test -p <crate> <name> -- --exact`, see it fail, and put the fix back.

Read why it fails: a timeout or a missing import is not the fault you fixed.

## Before you say it is done

- CI is green for this head: every job of the `ci` workflow, and of `android` when it ran. Count the jobs:
  a pull request with a conflict gets no new run, and the old green stays on screen.
- A job that fails and passes on a rerun is a fault to name, not to ignore.
- Say in the pull request what you ran, what it showed, and what is not checked.
