// Copied into the generated Android project by tools/release/android-patch.py, next to
// MainActivity.kt (the package line is rewritten to match).
//
// Coarse local-network fingerprint from Android LinkProperties without location permission: hashes
// transport-eligible active interface routes, subnet prefixes, DNS servers, and domain search, plus
// the OS network handle so roaming onto another Wi-Fi or unknown cellular network is detected
// before sending plain-http:// personal server credentials.
package to.synonym.pubkymusic

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import java.net.Inet6Address
import java.security.MessageDigest

object NetworkId {
    @Volatile
    private var watchRegistered = false
    private val watchLock = Any()

    @JvmStatic
    private external fun onNetworkChangedNative()

    @JvmStatic
    fun watch(context: Context) {
        synchronized(watchLock) {
            if (watchRegistered) return
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return
            val cb = object : ConnectivityManager.NetworkCallback() {
                private fun notifyChanged() {
                    runCatching { onNetworkChangedNative() }
                }

                override fun onAvailable(network: android.net.Network) = notifyChanged()
                override fun onLost(network: android.net.Network) = notifyChanged()
                override fun onCapabilitiesChanged(
                    network: android.net.Network,
                    networkCapabilities: NetworkCapabilities,
                ) = notifyChanged()

                override fun onLinkPropertiesChanged(
                    network: android.net.Network,
                    linkProperties: android.net.LinkProperties,
                ) = notifyChanged()
            }
            runCatching {
                cm.registerDefaultNetworkCallback(cb)
                watchRegistered = true
            }
        }
    }

    @JvmStatic
    fun current(context: Context): String {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return ""
        val net = cm.activeNetwork ?: return ""
        val handle = net.networkHandle.toString()
        val caps = cm.getNetworkCapabilities(net) ?: return ":$handle"
        if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
        ) {
            return ":$handle"
        }
        val lp = cm.getLinkProperties(net) ?: return ":$handle"
        val parts = ArrayList<String>()
        val iface = lp.interfaceName?.trim().orEmpty()
        if (iface.isNotEmpty()) parts.add("if:$iface")
        lp.domains?.trim()?.takeIf { it.isNotEmpty() }?.let { parts.add("dom:$it") }
        lp.linkAddresses.mapNotNull { la ->
            val addr = la.address ?: return@mapNotNull null
            if (addr.isLinkLocalAddress || addr.isLoopbackAddress) return@mapNotNull null
            if (addr is Inet6Address) {
                val b = addr.address
                val p64 = (0 until 8).joinToString("") { "%02x".format(b[it].toInt() and 0xff) }
                "p6:$p64/${la.prefixLength}"
            } else {
                val raw = addr.address
                val bits = la.prefixLength.coerceIn(0, 32)
                val masked = ByteArray(4)
                for (i in 0 until 4) {
                    val shift = (bits - i * 8).coerceIn(0, 8)
                    val mask = if (shift == 0) 0 else (0xff shl (8 - shift)) and 0xff
                    masked[i] = (raw[i].toInt() and mask).toByte()
                }
                "p4:${masked.joinToString(".") { (it.toInt() and 0xff).toString() }}/$bits"
            }
        }.sorted().forEach { parts.add(it) }
        lp.routes.mapNotNull { r ->
            val gw = r.gateway?.takeIf { !it.isAnyLocalAddress }?.hostAddress
            val dst = r.destination.toString()
            if (gw != null) "gw:$gw->$dst" else null
        }.sorted().forEach { parts.add(it) }
        lp.dnsServers.mapNotNull { it.hostAddress }.sorted().forEach { parts.add("dns:$it") }
        if (parts.none { it.startsWith("gw:") || it.startsWith("p4:") || it.startsWith("p6:") }) {
            return ":$handle"
        }
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(parts.joinToString("|").toByteArray(Charsets.UTF_8))
        val fp = digest.take(16).joinToString("") { "%02x".format(it.toInt() and 0xff) }
        return "$fp:$handle"
    }
}
