package dev.klaxon.v2.documents

import android.content.ContentResolver
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.Lifecycle
import app.tauri.plugin.Invoke

/** One user-selected destination per export. Only the picker can supply the URI. */
internal class WorkspaceDocuments(private val host: ComponentActivity) {
    private data class Request(val invoke: Invoke, val bytes: ByteArray)

    private var pending: Request? = null
    private val picker = host.registerForActivityResult(
        ActivityResultContracts.CreateDocument("application/json"), ::finishSelection)

    fun save(invoke: Invoke) {
        val args = invoke.getArgs()
        val name = args.opt("filename") as? String
        val contents = args.opt("contents") as? String
        if (args.length() != 2 || name == null || !filename.matches(name) || contents == null ||
            contents.isEmpty() || contents.length > MAX_BYTES) return invoke.reject(FAILURE)
        val bytes = contents.toByteArray(Charsets.UTF_8)
        if (bytes.size > MAX_BYTES) return invoke.reject(FAILURE)

        host.runOnUiThread {
            if (pending != null || host.isFinishing || host.lifecycle.currentState != Lifecycle.State.RESUMED) {
                return@runOnUiThread invoke.reject(FAILURE)
            }
            pending = Request(invoke, bytes)
            try {
                picker.launch(name)
            } catch (_: RuntimeException) {
                pending = null
                invoke.reject(FAILURE)
            }
        }
    }

    private fun finishSelection(uri: Uri?) {
        val request = pending ?: return
        if (uri == null) {
            pending = null
            return request.invoke.resolveObject(false)
        }
        if (uri.scheme != ContentResolver.SCHEME_CONTENT) {
            pending = null
            return request.invoke.reject(FAILURE)
        }
        Thread {
            val written = try {
                host.contentResolver.openOutputStream(uri, "wt")?.use { it.write(request.bytes) } != null
            } catch (_: Exception) {
                false
            }
            host.runOnUiThread {
                pending = null
                if (written) request.invoke.resolveObject(true) else request.invoke.reject(FAILURE)
            }
        }.start()
    }

    private companion object {
        const val FAILURE = "Could not save workspace document"
        const val MAX_BYTES = 1280 * 1024
        val filename = Regex("""klaxon-workspace-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z(?:\.details)?\.json""")
    }
}
