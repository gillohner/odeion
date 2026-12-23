// Copied into the generated Android project by tools/release/android-patch.py, next to
// MainActivity.kt (the package line is rewritten to match).
//
// Return link from Pubky Ring (`odeion://ring/done`, `/cancel`, `/error`): brings the running
// singleTask MainActivity to the front. Everything in the link besides the fixed path (such as
// query parameters and `errorMessage`) is ignored: never read, navigated to, shown or logged.
package to.synonym.pubkymusic

import android.content.Intent

object RingReturn {
    @Volatile
    private var pending: String? = null

    @JvmStatic
    fun handle(intent: Intent?) {
        if (intent?.action != Intent.ACTION_VIEW) return
        val data = intent.data ?: return
        if (data.scheme != "odeion" || data.host != "ring") return
        pending = when (data.path) {
            "/done" -> "done"
            "/cancel" -> "cancel"
            "/error" -> "error"
            else -> return
        }
    }

    @JvmStatic
    fun take(): String {
        val out = pending ?: return ""
        pending = null
        return out
    }
}
