package dev.klaxon.v2.links

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import app.tauri.plugin.Invoke

// Rust accepts only a normalized https:// URL on a named host before this call. Check its shape again.
internal fun externalLinkIntent(address: String): Intent? {
    if (address.length > 4096 || !address.startsWith("https://") || address.any { it.isWhitespace() || it.isISOControl() }) {
        return null
    }
    val uri = Uri.parse(address)
    if (uri.scheme != "https" || uri.host.isNullOrEmpty() || uri.userInfo != null) return null
    // A browsable VIEW: the default browser, or an app that verified this address's links.
    return Intent(Intent.ACTION_VIEW, uri)
        .addCategory(Intent.CATEGORY_BROWSABLE)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
}

internal fun openExternalLink(host: Activity, invoke: Invoke) {
    val args = invoke.getArgs()
    val intent = (args.opt("address") as? String)?.let(::externalLinkIntent)
    if (args.length() != 1 || intent == null) return invoke.reject("Invalid link")
    host.runOnUiThread {
        try {
            host.startActivity(intent)
            invoke.resolveObject(emptyArray<String>())
        } catch (_: ActivityNotFoundException) {
            invoke.reject("No browser")
        } catch (_: SecurityException) {
            invoke.reject("No browser")
        }
    }
}
