# Product rules

What Odeion is for, what it should be best at, and the rules a change must respect. How it looks and
behaves on screen is in [DESIGN.md](DESIGN.md); what works today is in the
[overview](guides/overview.md#where-it-stands).

## Who it is for

- **People who want their own music server at home** and play it on the speakers they already have. They
  don't have to be developers.
- **The people they share it with.** One node serves a household: each person has their own sign-in,
  bookmarks and collections ([ADR 0016](adr/0016-many-people-one-node.md), [access.md](access.md)).
- **People on Android without a node**, who play their streaming sources and songs on the phone
  ([ADR 0018](adr/0018-phone-mode-one-client-two-backends.md)).

## What it should be best at

1. **Collections, tags and people.** Making collections, tagging songs, filling collections from tags, and
   finding music through people. Collections and Discover have their own places in the menu.
2. **Being a good player.** A press answers at once, the sound is right, and every speaker behaves the same.
3. **Keeping your data yours.** Social data is written to your homeserver in open formats that other apps
   can read.

## Playing

- **Bit-perfect by default.** Every conversion is a named stage in the signal path, and the UI never says
  "bit-perfect" when something changed the sound.
- **One volume per zone.** The app shows and sets the device's own volume where the device has one, and follows it
  when the device reports a change. Digital gain never hides behind a bit-perfect label.
- **A USB DAC on the phone gets the best path by itself**, with nothing to choose. The app doesn't force the
  volume to 100 %, because the first sound could be far too loud.
- **Shuffle and repeat are modes of the zone**, not one-time actions. Turning shuffle off restores the order.
- **Play order is personal.** Which service a song plays from first is each person's setting, not the node's
  and not a collection's.
- **Prefer existing speaker protocols.** The node's own protocol is only for the app's built-in player.
- **An error in a zone is always shown.** Playback never just stops without a word.

## Streaming services

- **Each person uses their own accounts.** A song plays with the sign-in of whoever queued it, never with
  another listener's. The owner can choose that everyone plays with the node's sign-ins.
- **Signing in needs no developer account.** Where a service allows it, the app comes with what it needs; an
  app of your own is an advanced option. `tools/console-links.py` keeps the docs that way.
- **Nothing encrypted is decrypted.** An encrypted stream is refused, for playing and for downloads.
- **Downloads are real files**, from your own library and from TIDAL and Qobuz, that other players can open.
- **"Also on" and "Open in" are different things.** *Also on* switches to another service inside Odeion.
  *Open in* leaves for the service's own site or app.

## Collections, tags and people

- **Nothing becomes public by itself.** A collection is private until its owner shares it, and a tag is
  written only when someone adds it ([ADR 0011](adr/0011-tags-are-public.md)).
- **Nobody is put into the public index before they did something public.** Nexus is asked to read a person
  only after their own public share, tag, comment or follow, never at sign-in or for private use.
- **Tags are public**, because a private tag helps nobody find music. The UI must make that clear.
- **A tag belongs to one address.** Tags on the song and tags on one service's link are shown together as two
  groups, never merged. When the song isn't identified, no identity is made up for it.
- **Sharing what you listen to is "Post about this"**, an ordinary Pubky post with the song in it, written only when
  someone presses it. Listening history is separate: private, unless the person turns it off or makes it public.
- **Use the shared formats.** Collections, tags, bookmarks, follows and comments are social v1 objects; only
  reviews and listens are music kinds ([ADR 0014](adr/0014-music-on-social-v1.md)). No format of our own
  where a shared one exists.
- **Search on Pubky is about music.** Searches sent to Pinakes are limited to music types.

## The library

- **Audio files never go into a public folder.** Copies on the homeserver are under `/priv/`.
- **Identification settles by itself when the evidence is clear**, and asks only about real conflicts.
  Automatic matches are not written into files until the owner confirms them.
- **Identifying files goes to MusicBrainz or its mirror, never through Pinakes.** Pinakes knows only what people
  referenced, and all nodes would share one allowance there.
- **Where else a library song is may be asked of Pinakes, by its MusicBrainz ID or ISRC only** (owner,
  2027-01-01). Never file names, paths, private collections or who asks; in batches, with the answers kept;
  nothing while Pinakes isn't in use.
- **One way to know a song, for every screen:** an exact link, one MusicBrainz recording, or an ISRC that names
  one recording. Never title and artist, and never a link Pinakes only calls probable: that one is shown as
  probable and joins nothing.
- **MusicBrainz is asked at most once a second**, through one gate per process, with a contact address.
- **Long jobs run on the node, in the background.** They show progress, survive a restart and can be stopped.

## The node

- **Everything important works without Pubky and without Pinakes.** Then the library, speakers, services and radio go
  on, and the page says which external resource is missing.
- **Setup asks for one thing at a time** and only for what is still missing. A setup card can be dismissed.
- **A fix is made for every node**, in the code, never by hand in one node's database.
- **Updates keep data and names.** Names that installs and accounts depend on stay
  ([branding-compatibility.md](branding-compatibility.md)).
- **Nothing is collected in secret.** Usage insights are off until the owner turns them on, stay on the node,
  and each person can stop them ([usage-insights.md](guides/usage-insights.md)).

## What it deliberately does not do

- **No native iOS app.** On an iPhone the web app is first of all a remote for the node's speakers; playing in
  Safari comes second.
- **No second UI.** The browser, the apps and phone mode show the same page
  ([ADR 0012](adr/0012-one-client-tauri-shell.md)).
- **No Umbrel app.** Supported installs are the USB-stick installer, Docker and Linux.
- **No tool for linking sources by hand.** Links come from identification and from Pinakes; a wrong match is
  corrected with *Wrong match?*.
- **Phone mode is not a node on the phone.** It plays without a node from the services phone mode supports
  (TIDAL, Qobuz, Internet Archive, Audius, Jamendo, Podcasts and Internet radio), and the page hides what its backend doesn't offer.
