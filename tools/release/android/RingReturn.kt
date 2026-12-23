// Copied into the generated Android project by tools/release/android-patch.py, next to
// MainActivity.kt (the package line is rewritten to match).
//
// Return link from Pubky Ring (`odeion://ring/done`, `/cancel`, `/error`, each with the sign-in's key
// after it when the app opened Ring: ring_wait.rs): brings the running singleTask MainActivity to the
// front. Everything in the link besides that path (such as query parameters and `errorMessage`) is
// ignored: never read, navigated to, shown or logged.
package to.synonym.pubkymusic

import android.content.Intent

object RingReturn {
    private val PATH = Regex("/(done|cancel|error)(/[0-9a-f]{16})?")

    @Volatile
    private var pending: String? = null

    @JvmStatic
    fun handle(intent: Intent?) {
        if (intent?.action != Intent.ACTION_VIEW) return
        val data = intent.data ?: return
        if (data.scheme != "odeion" || data.host != "ring") return
        val path = data.path ?: return
        if (PATH.matches(path)) pending = path.substring(1)
    }

    @JvmStatic
    fun take(): String {
        val out = pending ?: return ""
        pending = null
        return out
    }
}
