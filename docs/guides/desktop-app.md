# The desktop and Android app

The Odeion app is the node's web page in its own window, for macOS, Windows, Linux and
Android. It connects to a node you have installed (see the [README](../../README.md#get-started));
it doesn't hold your library itself. On Android it also works
[without a node](#without-a-node-android). What it adds over a browser:

- it finds your node on the home network, and from anywhere once the node is signed in to Pubky;
- on a computer, it plays through that computer's sound outputs and DACs;
- on Android, it plays on the phone (speaker, headphones, Bluetooth, a USB DAC) and can keep
  music for offline listening.

## Install

Download from the [latest release](https://github.com/gillohner/pubky-music-node/releases/latest):

| System | File | First start |
| :-- | :-- | :-- |
| macOS | `pubky-music-macos-universal.dmg` | Drag it to Applications. The app isn't signed by Apple: the first time, right-click it and choose **Open**. If macOS still refuses, open **System Settings › Privacy & Security** and click **Open Anyway**. |
| Windows | `pubky-music-windows-x86_64-setup.exe` | The installer isn't signed: choose **More info**, then **Run anyway**. |
| Linux | `.deb` (Debian, Ubuntu) or `.AppImage` (others), x86_64 or arm64 | `sudo apt install ./pubky-music-linux-x86_64.deb`, or make the AppImage executable and run it. |
| Android, Google TV | `pubky-music-android-arm64.apk` | Open the file on the device and allow installs from that source. |

On a computer the installed app still carries its earlier name for now: "Pubky Music" in Applications,
the Dock, the Start menu and the Linux app menu (compat: pre-Odeion name; it is what lets updates
replace the installed app). Its window says Odeion. On Android the app is called Odeion.

**Android System WebView 111 or newer.** The Android app draws its pages with the device's Android
System WebView. Phones with Google Play keep it up to date by themselves. On a device where it is older
than version 111 (some TV boxes, Android builds without Play, emulators), pages are drawn wrong: Now
playing opens half way down the screen and covers are missing. The app then shows "Update Android
System WebView for Odeion to show correctly" with a button to its
[Google Play page](https://play.google.com/store/apps/details?id=com.google.android.webview); update it
there, or from the device maker's system update, and open the app again.

## Connect to your node

The app opens on a connect page that explains what connecting adds and what stays yours (your collections,
bookmarks, tags and music services). Use one of these:

- **Sign in with Pubky Ring:** once the node is signed in to Pubky (**Settings › Account**
  on the node), the app finds it through your Pubky account, at home or away. You approve twice: once
  for your account, once for the node.
- **Connect to a node by address:** open it to see the nodes on your home network. Click one, or type
  its address (for example `192.168.1.10:7788`), and press **Connect** to sign in with Pubky Ring. With
  the node's API token you need no Pubky Ring.

**On someone else's node** the app says whose node it is and asks before it opens Pubky Ring, noting
that your collections, bookmarks, tags and streaming accounts stay yours. You need
music access there: the owner gives it in **Settings › This node**. You then play their library
on your device and in the zones they opened to you; your device doesn't become a zone of their node.
While connected, **Settings › Account › Whose node this is** and the profile menu keep showing
whose node it is.

To disconnect at any time, choose **Leave this node** in the profile menu, in **Settings › This
device**, or when the node is out of reach; on Android you can also choose **Use on this phone**.
Leaving first moves `node.json` into the pending sign-outs folder and tries to sign out that device
on the node without signing you out of your homeserver. If the move fails, nothing is left and no
sign-out request goes out so you can try again. If the node is off or unreachable, or if the node
answered with `ended: false` because you connected using the node's own API token, leaving still
clears the app and opens the connect page with a note: either warning that the device may still be
signed in on the node and letting you try again (until confirmed or dismissed), noting that the
node's own API token still works and must be replaced on the node, or reporting an unreadable
pending sign-out file with Dismiss. When your account already has a kept phone session on this device (from using phone mode),
**Connect to my node** and **Use on this phone** stay ready on the connect page without asking Pubky
Ring again; an ordinary Pubky Ring node sign-in without a prior phone session ends its Step 1 session
after connecting. Each person's phone data folder stays separate on the device, though on a shared
device **Use on this phone** reopens the last left account without asking Pubky Ring again.

The app remembers the node. If the node's address changes (a new IP from the router), the app
finds it again on the network by itself.

## Without a node (Android)

On Android the app also works with no node: choose **Sign in with Pubky Ring** on the connect page. If
your account has no node, the app opens by itself after that one approval; if your node doesn't answer,
choose **Use on this phone**. This is phone mode. The app plays on the phone from your
own TIDAL and Qobuz accounts and from songs you add to the phone. It keeps what you do on your Pubky
homeserver, so a node you add later has it too.

- **Settings › Music services:** sign in to TIDAL (Sign in with TIDAL, or a code on
  link.tidal.com) and to Qobuz (on Qobuz's own page in your browser), or use **Audius**, the
  **Internet Archive**, **Podcasts**, **Internet radio**, and **Jamendo** (shown when the build
  includes a Jamendo client id, and omitted everywhere on the phone otherwise) with no account.
  Podcasts lets you subscribe by RSS address, refresh feeds, resume newest episodes, and mark
  episodes played or unplayed; Internet radio links to the Radio page with featured channels
  (Radio Paradise and SomaFM) and station search. You can also connect your own
  **OpenSubsonic** (Navidrome, Airsonic, Gonic, Ampache, LMS, or another Odeion node),
  **Jellyfin / Emby**, or **Plex** media server (either by *Sign in with Plex* or server address and
  token). Remote servers must use `https://` so your address and sign-in stay encrypted; plain
  `http://` is allowed only for local addresses on your network (`localhost`, `.local`, or a private
  IP); when roaming onto another network with a saved plain `http://` server, Settings › Music services
  asks you to confirm the network before sending credentials or playing. Server sign-ins stay on the phone and sync between your devices only through the encrypted
  sources vault on your homeserver. On Android release APKs (excluded from Google Play `.aab`
  builds), **YouTube** is available as an opt-in unofficial audio-only source, off by default behind
  a plain warning (no Google account, no cookies, no Data API key needed; updates from official
  `yt-dlp` GitHub releases with `SHA2-256SUMS` verification only when you tap *Update yt-dlp*). Every
  source has its own on/off switch; turning one off hides it from Search, Home and item pages so
  nothing asks it again until you turn it back on. Your
  TIDAL and Qobuz sign-ins go to your
  sources vault on your homeserver, encrypted, and your nodes can use them. A sign-in you already made on
  your node shows up on the phone the same way, when the node made it with the same app (the built-in
  one, not a TIDAL client of your own).
- **Search** finds songs, albums and artists on TIDAL, Qobuz, Jamendo, your connected personal
  servers (OpenSubsonic, Jellyfin, Plex), and among your own songs; choose
  the Internet Archive, Audius, Podcasts or Internet radio chip to search them without slowing down
  everyday search. Their pages, bookmarks, collections and queue work as on a node, and you can
  download podcast episodes, recordings from Internet Archive items, and songs from TIDAL, Qobuz,
  and your personal servers (OpenSubsonic, Jellyfin, Plex) to keep on this phone (live internet radio
  is never downloaded). You can also import playlists from OpenSubsonic and Jellyfin into private
  Pubky collections.
- **Bookmarks** and **listens** are written to your homeserver as your node writes them, and so is the
  streaming quality you choose. Listens follow the listen history setting you chose on your node (off,
  private or public). Songs with the same MusicBrainz recording or ISRC appear once across Search, tag
  pages, smart collections, and Bookmarks (showing the winning source in your play order), with
  per-link ISRCs kept in a permanent cache (`isrc-cache.json`). What you change while offline goes up at
  the next sync once the phone is online again: within 15 minutes, or at once with your next change.
- **My songs** (the Library tab on a phone, Library or My songs in the sidebar) lists the songs on the phone.
  **Add songs** opens the phone's file picker. The files are copied into the app's own storage, and
  nothing else on the phone sees them. A song you added can be bookmarked, and its plays kept as listens,
  when its tags carry a MusicBrainz recording id or an ISRC (as on a node).
- **Settings › Account › Keep added songs on my homeserver** copies the songs you add to your
  homeserver (`/priv/pubky.music/files/`, private), where your node finds them. It is on by default only
  when your homeserver is the one installed with your Odeion node. Songs over 300 MB, and songs your
  homeserver refuses (too big for it), stay on the phone only; the setting says how many. A song you
  remove from your homeserver isn't copied again.
- **Settings › This device › Connect to a node** goes back to the connect page. Your sign-ins and songs
  stay on the phone for the next time you use it without a node.
- **Now playing › Lyrics** shows the words of a song you added from its tags, and those of any other song
  from LRCLIB (lrclib.net). It is asked only when you open *Lyrics*, with the song's title,
  artist, album and length. What it found stays on the phone and shows without a network.

Not in phone mode: your node's library and zones, reviews and other services (smart collections still sync with your homeserver, and rules that need your node's library or play history stay with the collection until opened on a node). Your node takes in what the phone wrote when it next syncs with your homeserver (when it
starts, after a change of its own, or Save now in Your library). Each
person who uses phone mode on the phone has their own folder in the app. A TIDAL song is fetched into the
app's cache while it plays, and the cache keeps the last three.

## Playing on this computer or phone

While connected at home, the app adds this device as a speaker on the node: "<computer name> ·
<sound output>" on a computer, "<phone model> · Speaker or headphones" on Android. Pick it with the
zone button in the player bar, like any other speaker. On Linux it plays bit-perfect to a DAC; on
macOS and Windows it goes through the system's sound output. Computers that play to a DAC this way
can be grouped in sync, like squeezelite players (Settings › Playback › Group outputs).

Only the node the app is connected to can play to this device: each time the app starts it makes
a new key and gives it to that node, with nothing for you to set up. With the node on the same
computer (`localhost`), the player is reachable from this computer only. Otherwise the node
connects to it on TCP port 7790: allow that if your firewall asks.

Away from home the app still controls the node and its speakers, but this device isn't offered as
a speaker then.

### This phone (Android)

On Android, **This phone** in the zone button plays the music in the app itself: the app opens the
song from your node (at home, or through remote access away from home) and plays it through the
phone's output the same way the phone's own zone does. With a USB DAC that means Auto, bit-perfect
or Exclusive USB as chosen in Settings › This device, and the DAC gets the song's own rate (a
44.1 kHz FLAC arrives at 44.1 kHz, not at Android's 48 kHz). Now playing › Details › Output says
what the DAC gets, as for any zone. It keeps playing with the screen off and goes on to the next
song by itself.

A few streams the app can't play itself (a radio playlist, a format it doesn't decode) play through
Android's mixer instead; Details › Output then says "Android mixer". The phone's own zone stays on
the node for other controllers; while the app plays, the node starting that zone pauses the app
(one stream at a time on the phone's output), and the app playing again takes it back.

### Downloads (Android)

In the app, the ⋯ menu of a song, an album or a collection of your library has **Download**: the
app copies the original files to the phone (its own storage, nothing else on the phone sees them)
and plays them without your node. A collection keeps its songs from your library; songs it has from a
streaming service (TIDAL and the like) stay online and are not downloaded. Streaming services'
songs have no Download.

**Your library › Downloads** (or Downloads in the sidebar) is the storage screen: what is on the
phone (albums, collections, songs, each with its size), the total against the limit, what is
downloading now, **Remove** for each, and **Remove all downloads**. Removing takes away the
phone's copy only; your library and collections stay as they are. The limit is 10 GB until you change
it there, and downloads always leave 1 GB free on the phone; when they reach either, they stop and
the screen says so. Unfinished song copies count against the limit too, and the app checks the
bytes as they arrive even if the node's file size is out of date. Songs on the phone carry a small
download mark in lists and on album tiles.
The app brings its copies up to date every 15 minutes while it reaches your node, and when a file
changes on the node (replaced, retagged), the phone gets the new one.

A downloaded song plays from the phone's copy, also while the app reaches your node (no stream,
no mobile data); Now playing › Details › Output then says "From this phone". With no network (or the
node off), the app opens what the phone keeps by itself and plays it the same way, through "This
phone" with its USB DAC path; it goes back to your node when it answers again and nothing is
playing.

## Updates

On macOS, Windows and the Linux AppImage, the app checks for a new version when it starts and
asks before installing it. The Linux `.deb` is updated like other packages: install the new
`.deb` over the old one.

The app's version is in **Settings › This device**, under **Odeion app**.

On Android (the `.apk` from the release page), the app checks when it starts, and when you come back
to it after 12 hours or more, and asks "Odeion X is available
(this is Y). Install it now?". After **Install** it downloads the update; Android then asks you to
confirm. The first time, Android needs your permission for Odeion to install apps: the app says so
and opens that setting; turn on **Allow from this source** and go back to Odeion. Your settings and
downloaded music stay. After **Later** it leaves you alone about that version for a day. To look
yourself at any time, press **Check for updates** in **Settings › This device › Odeion app**.

## Subsonic apps instead

Any OpenSubsonic app (Symfonium and Amperfy on phones, Feishin on desktops) works with the node
too: server `http://<node address>:7788`, user `pubky`, and the access token as the password.
