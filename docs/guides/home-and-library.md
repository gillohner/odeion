# Home, Library, radio and downloads

What Odeion shows and plays from your own TIDAL and Qobuz accounts, on a node and in the app without
a node (phone mode). Everything here uses your own sign-in for each service (Sources › TIDAL,
Sources › Qobuz; in the app: Settings › Streaming services). Nothing is shown for a service you
haven't signed in to (after a sign-out, "New from artists you like" can stay for up to 30 minutes:
it is kept that long).

## Library: your TIDAL and Qobuz music

Library shows the songs, albums and artists you saved on TIDAL or Qobuz, and your playlists there
(as Collections), as **Your TIDAL** and **Your Qobuz**. They are read live from the service and play
at once; nothing is imported.

- In the app without a node: under **My songs**, above the songs you added to the phone. "No songs
  on this phone yet" shows only when there is nothing there and nothing on your services.
- On a node: under **Your library › My music**, for the node's owner. Import into the node's
  Bookmarks stays on Sources › TIDAL.
- A collection opens its own page with its songs; Play on a tile plays it.
- What was shown last time shows at once while the services answer; a page opened again asks them
  afresh.

## Home

Home starts with your services' rows, then what people on Pubky play:

- **New from artists you like**: albums and singles from the last six months by the artists you
  saved (the 15 you saved most recently), newest first.
- **Discover**: songs in the vein of the songs you saved on TIDAL that you haven't saved, each with
  why it is there on the line under it ("Because you saved “Says”"); none of your latest 1000 saved
songs comes up. It is the same all week and changes the next.
- **Your collections on TIDAL** (or Qobuz).
- On a node: Listening now, Recently played and the rest of Home as before, then the Pinakes rows
  (trending songs, albums and artists, people you follow, tags, concerts, podcasts).
- In the app without a node: Pinakes' trending songs, albums and artists and New on Pubky, asked by
  the phone itself, each item one that plays from your TIDAL or Qobuz.

A row with nothing in it is not shown. A service's own mixes and "recently played" are not offered
by the services' interfaces Odeion uses, so there are no such rows. With no service signed in, the
app's Home says where to sign in.

**Shuffle my music** (top of Home, beside Edit Home; on a phone the shuffle icon) plays your own
songs and the songs you saved on TIDAL and Qobuz, shuffled.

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
