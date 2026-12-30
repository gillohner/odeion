// Copied into the generated Android project by tools/release/android-patch.py, next to
// MainActivity.kt (the package line is rewritten to match), and removed for `.aab` builds
// (`--without-youtube`).
//
// Lazily copies the APK's compressed Python stdlib + yt-dlp zipimport bundle from `assets/python`
// into `files/python` on first YouTube use, leaving startup untouched while YouTube is off.
package to.synonym.pubkymusic

import android.app.Activity
import android.os.Build
import java.io.File
import java.util.zip.ZipFile

object YoutubeAssets {
    private val LOCK = Any()

    private fun resolveNativeLibInfo(ctx: android.content.Context): Pair<String, String> {
        val nativeDir = ctx.applicationInfo.nativeLibraryDir
        if (nativeDir != null && File(nativeDir, "libpython3.14.so").isFile) {
            val leaves = File(nativeDir).listFiles()
                ?.mapNotNull { f ->
                    val n = f.name
                    if (n.startsWith("libpy_") && n.endsWith(".so")) {
                        n.removePrefix("libpy_").removeSuffix(".so")
                    } else null
                }
                ?.sorted()
                ?.joinToString(",")
                ?: ""
            return nativeDir to leaves
        }
        val apks = buildList {
            ctx.applicationInfo.sourceDir?.let { add(it) }
            ctx.applicationInfo.splitSourceDirs?.forEach { add(it) }
        }
        for (apk in apks) {
            val file = File(apk)
            if (!file.isFile) continue
            val hit = runCatching {
                ZipFile(file).use { zf ->
                    for (abi in Build.SUPPORTED_ABIS) {
                        val prefix = "lib/$abi/"
                        if (zf.getEntry("${prefix}libpython3.14.so") != null) {
                            val leaves = mutableListOf<String>()
                            val entries = zf.entries()
                            while (entries.hasMoreElements()) {
                                val name = entries.nextElement().name
                                if (name.startsWith(prefix) && name.endsWith(".so")) {
                                    val leaf = name.substring(prefix.length)
                                    if (leaf.startsWith("libpy_")) {
                                        leaves.add(leaf.removePrefix("libpy_").removeSuffix(".so"))
                                    }
                                }
                            }
                            leaves.sort()
                            return@runCatching "$apk!/lib/$abi" to leaves.joinToString(",")
                        }
                    }
                    null
                }
            }.getOrNull()
            if (hit != null) return hit
        }
        return (nativeDir ?: "") to ""
    }

    /**
     * Returns `<python_home>\n<native_lib_base>\n<comma-separated libpy leaves>`.
     * Blocking: call from a background thread, never the main thread.
     */
    @JvmStatic
    fun prepare(activity: Activity): String {
        val ctx = activity.applicationContext ?: activity
        val dst = File(ctx.filesDir, "python")
        synchronized(LOCK) {
            val want = ctx.assets.open("python/stamp").bufferedReader().use { it.readText().trim() }
            val haveFile = File(dst, "stamp")
            val have = if (haveFile.isFile) haveFile.readText().trim() else ""
            if (want != have || !File(dst, "python314.zip").isFile || !File(dst, "yt-dlp").isFile) {
                dst.mkdirs()
                for (name in listOf("python314.zip", "yt-dlp", "stamp")) {
                    val tmp = File(dst, "$name.part")
                    ctx.assets.open("python/$name").use { inp ->
                        tmp.outputStream().use { out -> inp.copyTo(out) }
                    }
                    val target = File(dst, name)
                    if (!tmp.renameTo(target)) {
                        tmp.copyTo(target, overwrite = true)
                        tmp.delete()
                    }
                }
            }
        }
        val (libBase, leaves) = resolveNativeLibInfo(ctx)
        return "${dst.absolutePath}\n$libBase\n$leaves"
    }
}
