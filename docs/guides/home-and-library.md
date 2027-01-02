# Home, Library, radio and downloads

What Odeion shows and plays from your own TIDAL and Qobuz accounts, on a node and in the app without
a node (phone mode). Everything here uses your own sign-in for each service (Settings › Music
services). Nothing is shown for a service you
haven't signed in to (after a sign-out, "New from artists you like" can stay for up to 30 minutes:
it is kept that long).

## Library: your TIDAL and Qobuz music

Library shows the songs, albums and artists you saved on TIDAL or Qobuz, and your playlists there
(as Collections), as **Your TIDAL** and **Your Qobuz**. They are read live from the service and play
at once; nothing is imported.

- In the app without a node: under **My songs**, above the songs you added to the phone. "No songs
  on this phone yet" shows only when there is nothing there and nothing on your services.
- On a node: under **Your library › My music**, for the node's owner. Import into the node's
  Bookmarks stays on Settings › Music services › TIDAL.
- A collection opens its own page with its songs; Play on a tile plays it.
- What was shown last time shows at once while the services answer; a page opened again asks them
  afresh.

## Home

Home is yours: everything you already listen to, collected or follow, on your node (as the owner or a
listener) and in the app without a node:

- **Listening now** (on a node): other people listening on the node's speakers.
- **Recently played**: albums and songs you played lately (on a node, your library; on a phone
  without a node, your local play history including TIDAL and Qobuz plays — kept only on that
  phone and cleared if you reset the app).
- **Your collections**: your own and followed collections.
- **Recently added**: new albums in your library together with your latest saved songs (bookmarks
  and your saved songs on TIDAL and Qobuz).
- **Your collections on TIDAL** (or Qobuz) and **Your albums on TIDAL** (or Qobuz).
- **Forgotten bookmarks**: saved songs you haven't heard in a while.
- **Yours on Pubky**: when signed in with Pubky, recent picks you tagged yourself.
- **New from artists you like**: recent albums and singles from artists you saved on your services.

Change the rows and their order with **Edit Home** (`home_layout` in Settings › Account), and use
**Discover more music** at the bottom to open **Discover**. A row with nothing in it is not shown.
With no service or library music yet, Home says where to connect or add music.

**Shuffle my music** (top of Home, beside Edit Home; on a phone the shuffle icon) plays your own
songs and the songs you saved on TIDAL and Qobuz, shuffled.

## Recent searches

With the search box empty, **Recent** lists what you opened or played from a search and the searches you ran,
newest first, at most ten: in the empty Search page, and under the box on every other page. Tap one to open or
run it again; while you type, earlier searches that match come first. A search counts once you press Enter;
links, Pubky keys, invites and codes are never kept. **×** and **Clear all** can be undone. The list stays in
this browser or app, is not sent to the node or your homeserver, and goes when you log out. Switch it off under
**Settings › Account › Remember searches**, which also clears it.

## Discover

**Discover** (both `/discover` and **Search** before you type) is for finding music you don't
already own or bookmark, on a node and in the app without a node:

- **New from artists you like**: recent releases from your saved service artists and (on a node)
  your library artists, with releases already in your library or saved on your services left out.
- **Suggested on TIDAL**: songs in the vein of the songs you saved on TIDAL (with *Because you
  saved …*), updated weekly and excluding songs already in your library or saved.
- **Recommended for you** (on a node with ListenBrainz connected).
- **From people you follow**, **New collections**, **Tags to explore**, **Trending songs / albums /
  artists** (*Today / This week / This month*), **People with similar taste**, **Concerts near you**
  (on a node), **Podcasts**, and **New on Pubky**.

Songs already in your library or bookmarks (including your saved songs on TIDAL and Qobuz) are left
out of the new-music rows on Discover (for the owner, a listener, and in phone mode), while **Yours on Pubky** on Home keeps them. Smart collections,
tag pages, and **Bookmarks** show one row per song across matching MusicBrainz recordings and ISRCs
(with the winning source's badge, cover, and album in your play order, and other sources under **⋯ › Sources…**),
while hand-made collections keep each entry as you added it and note when a song is already in the collection. Both owners and listeners can duplicate a shared collection into their own private collections, propose tags from Now playing **⋯ › Tag these**, and configure USB DAC modes and keyboard shortcuts in **Settings › This device**. Change what
shows on Discover with **Edit Discover** (`discover_layout`, starting from your existing Home row
order and hidden rows when Discover hasn't been arranged separately). Setting **Make my Home the
default for everyone** in Settings › This node copies both your Home and Discover layouts.

## Shuffle and radio

Shuffle is a mode of each zone (the Shuffle button): turning it off puts the queue back in its
order. It never plays the same artist or album twice in a row where another one is near. On a node
it also plays songs you haven't heard for a long time earlier and songs you often skip later. A song
you leave for another (Next, or picking another song) before its half counts as a skip; skips are
kept apart from plays and listens.

Radio (Start radio on a song; the radio button of a zone) keeps a zone playing when its queue ends:

- after a song of your library: similar songs of your library;
- after a TIDAL song: TIDAL's own radio for that song;
- after a Qobuz song: more by its artist from your Qobuz.

Each song radio adds says why under its title in the queue ("TIDAL radio after “Says”", "Like
“Says”", "More by Nils Frahm"). Radio runs on a node's zones.

## Downloads from TIDAL and Qobuz

A TIDAL or Qobuz song's, album's or collection's ⋯ has **Download to this phone** (the app without a
node) or **Download to your library** (a node's owner).

- Each song is saved as a file at the best quality your account streams: FLAC (or MP3 where that is
  what Qobuz sends) with its title, artist, album, number (and disc, for an album of several), year
  and cover. TIDAL hi-res that comes
  as an MP4 stream is saved as FLAC at CD quality, so it can carry its tags. A song the service
  sends in another format (AAC) is kept as it comes, as `.m4a`, without tags.
- In the app: the songs join your songs on the phone and play in airplane mode. With **Keep added
  songs on my homeserver** on (it is, by default, when the homeserver is your own one installed with
  your node), they are copied to your homeserver like songs you add.
- On a node: they go into the library folder `service-downloads` in the node's data folder
  (`Artist/Album/NN Title.flac`), which is added to the library and scanned when a download ends.
  TIDAL downloads on a node need both TIDAL sign-ins: the official one (it lists the album's or
  collection's songs) and full tracks (it sends the files).
- My songs and My music list the downloads under way, with Cancel; a message says when one is done.
- Only what the service sends unencrypted is saved; nothing is decrypted.

## Big songs that start sooner

TIDAL and Qobuz songs are read ahead of what plays, so a short pause in the network is not heard,
and a big song starts within a few seconds while the rest comes. One song of one account is fetched
at a time: the next song is asked for only once the one playing is wholly fetched, so a service never
sees two plays at once.
