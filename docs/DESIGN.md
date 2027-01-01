# UI rules

For every change to the page in `crates/pm-web`. The layouts with their measurements are in
[ux/responsive.md](ux/responsive.md), and what the product should do is in [PRODUCT.md](PRODUCT.md). Rules marked
*(lint)* are checked by `tools/design-lint.js`; others name the page test that covers them.

## Layout

- **Two layouts:** phone under 600 px, desktop from 600 px, tablets included. A phone on its side keeps the phone
  layout, and a person can choose one in Settings (Desktop needs 480 px). `shellFor()` in `03-dialogs.js` decides, so
  a new phone style asks `html[data-shell="phone"]`, not the width.
- **Same parts at every width.** Only the arrangement and the density change, never what a control does.
- **The menu is the same everywhere:** Home, Discover, Collections, Library, and Zones when there is a node.
  A place that the person's role or the backend doesn't have is left out (`tools/ui-simple-ux-places.js`).
- **Settings has at most five pages:** Account, Music services, Playback, This device and, for the owner, This
  node. What is rarely needed goes under *Advanced* on the page it belongs to.
- **Screens don't scroll, lists do.** Now playing on a phone is one screen; Up next, Lyrics and More open over
  it as sheets (`tools/ui-nowplaying-phone.js`).
- **Nothing overlaps or runs off the side**, also with large text (`tools/ui-overlap.js`,
  `tools/ui-text-zoom-fit.js`).

## Controls

- **One job, one behaviour.** The same control looks and acts the same everywhere, and every copy shows the same
  state. Share the reader, the setter and the drawing between copies.
- **Every press answers at once and acts once.** Return the promise from the handler and `busy()` does the
  rest: it marks the control, shows a spinner after 150 ms and drops further presses (`tools/ui-busy.js`).
- **Going to a page answers at once too:** the place is marked, then a skeleton, then "Still loading…". A newer
  page replaces an older one that is still loading, and a late answer never draws over it.
- **The transport is always Shuffle · Previous · Play/Pause · Next · Repeat.** Shuffle and repeat show whether
  they are on, with `aria-pressed` and a dot, not with colour alone (`tools/ui-shuffle-repeat.js`).
- **One volume slider for the current zone on screen at a time.** Where the player bar has no room, its volume button
  opens one (`tools/ui-volume.js`). The Zones page has a slider per zone.
- **Touch targets reach 44 px on a phone** and 40 px on other touch screens. Reach may go past what is drawn, but
  two neighbours never share it (`tools/ui-phone-*-targets.js`).
- **A row has one main action**, a press on it. The rest is in its ⋯ menu; on a phone a swipe right is *Play next*
  and a swipe left is *Add to collection*.
- **A destructive action asks first or can be undone.**

## States

- **Loading, empty, failed and gone are four different states.** A failed read never looks like "nothing here":
  it says what failed and offers *Try again* in its place (`tools/ui-failed-reads.js`).
- **An error stays readable.** The next message waits, and a message shows over an open dialog
  (`tools/ui-toasts.js`).
- **A redraw keeps the person's place:** scroll, focus, open sections and half-typed text.
- **Show only what works for this person.** A listener doesn't see the owner's buttons
  (`tools/ui-listener-buttons.js`).

## Look

- **Take sizes from the scales** at the top of `app.css`: `--fs-*`, `--sp-*`, `--r-*`, `--z-*`, `--fw-*`. No plain
  values where a step exists *(lint)*.
- **Motion has three durations** (`--dur-fast`, `--dur-base`, `--dur-slow`) *(lint)*. Things move with transform and
  opacity, so nothing reflows; a progress bar may change its width. With reduced motion the durations are 0.
- **Both themes, always.** Every pair of colours is at WCAG AA (`tools/palette-contrast.js`).
- **Icons come from `icon()`**, never emoji or symbols in text. Every button has a component class *(lint)*.
- **No rule for a control that has gone.** Every `#id` a stylesheet names is one the page or the script can draw *(lint)*.
- **Covers carry a small mark** of where the music plays from. No other logos or copied layouts.
- **Tags look as on pubky.app:** the same colour for the same word (`tools/tag-colour-check.js`), with the
  people who tagged it. They sit in the top card of a song, album or artist. A chip is 32 px high everywhere;
  a finger's target reaches past it to 44 px in height, and the × and move icon stay close to the label, 28 px
  wide (`tools/ui-tag-chip.js`).

## Keyboard and screen readers

- Everything works with the keyboard, with a visible focus ring. Esc closes the topmost layer.
- While a dialog is open the keyboard is the dialog's: the player's shortcuts do nothing (`tools/ui-dialog-keys.js`).
- Every button has a name that says what it does and to what.
- Messages are announced: errors as `alert`, the rest as `status`.
- `tools/ui-a11y.js` checks names, focus, contrast and the 375 px width.

## Words

- **Bookmarks**, never Favourites, and **Collections**, never Playlists *(lint)*. A service's own playlists keep their
  name. API paths and stored names keep the old words.
- Plain words for devices and faults: "AirPlay", not an output id; what happened and what to do, not an
  error code.
- Numbers of a thousand or more have a separator.

## Code

- The page's script is one script in parts; read [its README](../crates/pm-web/ui/README.md) before you add a part.
- Text from anywhere goes through `esc()` before it goes into HTML, and an id through `encodeURIComponent()` before it goes
  into an address.
- The Content-Security-Policy allows no inline handlers and no `eval` ([SECURITY.md](SECURITY.md)).
