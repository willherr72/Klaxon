package dev.klaxon.v2.notes

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import app.tauri.plugin.Invoke

// Rust validates the mapped vault and note path and encodes both components before this call.
internal fun mappedNoteIntent(address: String): Intent? {
    if (address.length > 4103) return null
    val uri = Uri.parse(address)
    if (uri.scheme != "obsidian" || uri.encodedAuthority != "klaxon-open" ||
        !uri.encodedPath.isNullOrEmpty() || uri.encodedFragment != null) return null
    val fields = uri.encodedQuery?.split('&', limit = 3) ?: return null
    if (fields.size != 2 || !fields[0].startsWith("vault=") || fields[0].length == 6 ||
        !fields[1].startsWith("file=") || fields[1].length == 5) return null
    return Intent(Intent.ACTION_VIEW, uri).setPackage("md.obsidian")
}

internal fun openMappedObsidianNote(host: Activity, invoke: Invoke) {
    val args = invoke.getArgs()
    val intent = (args.opt("address") as? String)?.let(::mappedNoteIntent)
    if (args.length() != 1 || intent == null) return invoke.reject("Invalid note reference")
    host.runOnUiThread {
        try {
            host.startActivity(intent)
            invoke.resolveObject(emptyArray<String>())
        } catch (_: ActivityNotFoundException) {
            invoke.reject("Obsidian unavailable")
        } catch (_: SecurityException) {
            invoke.reject("Obsidian unavailable")
        }
    }
}
