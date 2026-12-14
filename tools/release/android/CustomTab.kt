// Copied into the generated Android project by tools/release/android-patch.py, next to
// MainActivity.kt (the package line is rewritten to match).
//
// "Log in with Pubky Passport" on the node's Log in screen (src/lib.rs `open_external`): the
// node's sign-in request opens at Passport in a Custom Tab, over the app and in the browser's
// own storage (Chrome keeps Passport's identity there between log ins), not in the app's WebView.
// Passport posts its approval to the relay the node waits on; closing the tab comes back to the
// waiting Log in screen, which logs in once the node says so.
//
// Without androidx.browser: a Custom Tab is a VIEW intent that carries the session extra
// (CustomTabsIntent's own EXTRA_SESSION, null for no session). A browser without Custom Tabs
// opens it as a page; no browser at all is logged and nothing opens.
package to.synonym.pubkymusic

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Log

object CustomTab {
    private const val TAG = "PubkyMusic"
    private const val EXTRA_SESSION = "android.support.customtabs.extra.SESSION"

    /** The intent that opens `url` (https only) in a Custom Tab, or null for any other link. */
    @JvmStatic
    fun intent(url: String): Intent? {
        val uri = Uri.parse(url)
        if (uri.scheme != "https") return null
        return Intent(Intent.ACTION_VIEW, uri)
            .addCategory(Intent.CATEGORY_BROWSABLE)
            .putExtras(Bundle().apply { putBinder(EXTRA_SESSION, null) })
    }

    @JvmStatic
    fun open(activity: Activity, url: String) {
        val i = intent(url) ?: run { Log.w(TAG, "Custom Tab: not an https link"); return }
        try {
            activity.startActivity(i)
        } catch (e: ActivityNotFoundException) {
            // Never the link itself in the log: it carries the sign-in's relay secret
            Log.w(TAG, "Custom Tab: no browser to open Pubky Passport")
        }
    }
}
