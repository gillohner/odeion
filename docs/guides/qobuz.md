# Qobuz

The node plays full tracks from Qobuz, up to 24-bit/192 kHz, through the private API Qobuz's own
players use. This is unofficial and can stop working at any time. It needs a paid Qobuz streaming
plan (Studio or Sublime; download-only plans do not stream).

## Sign in

Open **Settings › Music services › Qobuz** and choose **Sign in at Qobuz**. Qobuz's own sign-in page opens in your browser, returns here with a one-time address, and signs you in automatically. In the app this also works away from home, when it reaches your node through remote access. If that page can't reach this node, or asks you to paste its address, open **Landed on a page that didn't load?** and paste the address from your browser's address bar. No email or password goes through Odeion, and no app ID, app secret, API application or config import is needed.

On sign-in, Odeion reads the current Qobuz web player's public login page and bundle to discover its app ID, signing secrets and OAuth `privateKey`, and caches them together with the bundle URL (per node, or on this phone). Later sign-ins reuse that cache. If Qobuz refuses the signature, app ID or `privateKey`, Odeion refreshes those values from `bundle.js` once and retries without signing anyone out. It looks at the web player at most once every five minutes, or once a minute after a look that could not reach Qobuz or was interrupted. What a look found is reused for at most ten minutes, unless Qobuz refused those values; refused values are not tried again until the next look. Every request to Qobuz uses one fixed browser User-Agent, never Odeion's own.

Your sign-in code goes only to Qobuz once; neither the code nor the `privateKey` is logged, shown or included in errors. Each person signs in with their own account, and Odeion keeps only that person's session token. On a node, each waiting sign-in carries a 192-bit one-time random path value good for ten minutes, tied to who started it (and, for listener accounts, to the browser, or the app's own connection through remote access, it was started in); a wrong, used, expired or someone else's return changes nothing.

Errors are shown in place:

- **This Qobuz account is free**: full tracks need a paid Qobuz plan.
- **Qobuz refused the sign-in code**: Qobuz turned down that one-time code (or it already ran out); press **Sign in at Qobuz** to try again.
- **Qobuz refused this sign-in**: Qobuz turned down this sign-in for a reason other than its app values; nobody else is affected.
- **Qobuz would not stream for this account**: Qobuz accepted the sign-in but turned down the signed stream check for this account, for a reason other than its app values; try again later. Nobody else is affected.
- **Qobuz changed its web player**: automatic discovery failed, or Qobuz refused what it found; Odeion looks again after five minutes.
- **Could not reach Qobuz**: a network problem, a timeout or a busy Qobuz; "try again later" means in about a minute.
- **Qobuz setup was interrupted**: the last look at the web player did not finish (for example, the page was closed during sign-in); try again in a minute.

Signed in, the page shows the account, plan and available quality. **Quality** can cap playback at
Max (up to 24-bit/192 kHz), CD (16-bit/44.1 kHz), or MP3 320 kbps. **Sign out** forgets only that
person's session; the node-wide app cache stays.

## When it stops working

If Qobuz ends a session (`401`), Odeion forgets the session, switches Qobuz off and keeps your **Quality** setting and Qobuz bookmarks, with **Qobuz ended the session. Sign in again.** and the **Sign in at Qobuz** button. There are no silent retries with a dead session. If Qobuz refuses the app values and a fresh look at the web player does not work either, Qobuz switches itself off and says why, with **Try again**. A track Qobuz refuses for another reason fails only that track. When Qobuz cannot be reached or is busy, also during a refresh and in the minute after a look that could not reach the web player or was interrupted, the track fails for now (a browser gets "service unavailable", not "not found") and Qobuz stays on. A rotated app secret or `privateKey` is refreshed without removing anyone's user token. Qobuz links keep opening on qobuz.com meanwhile.

## Admin override and backups

Normally no configuration is necessary. An administrator can silently override discovery with
`[qobuz] app_id` and `app_secret` (plus `private_key` for browser sign-in) in `node.toml`, or
`PM_QOBUZ_APP_ID`, `PM_QOBUZ_APP_SECRET`, and `PM_QOBUZ_PRIVATE_KEY`. `app_id` and `app_secret` are
both needed; one alone is ignored with a warning in the log. When set, those values win and
web-player discovery and refreshes are skipped.

The cached app values and each person's session token are treated like sign-ins: a backup carries
them only under your passphrase. Sign-in codes are never kept or included.
