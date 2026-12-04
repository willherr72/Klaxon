package dev.klaxon.v2.alerts

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.concurrent.Executors

@InvokeArg
class AlertArgs {
    var action: String = ""
    var payload: String? = null
}

/** The planner's side of reminder alerts: one command, answered in JSON by [Alerts]. Reached through Rust only. */
@TauriPlugin
class OwnerAlertsPlugin(private val host: Activity) : Plugin(host) {
    private companion object {
        // Reading and saving the book stays off the main thread, one request at a time and in order.
        val worker = Executors.newSingleThreadExecutor { run -> Thread(run, "klaxon-alerts") }
    }

    @Command
    fun alerts(invoke: Invoke) {
        val args = invoke.parseArgs(AlertArgs::class.java)
        worker.execute {
            try {
                invoke.resolve(JSObject().put("reply", Alerts.handle(host, args.action, args.payload)))
            } catch (_: Exception) {
                // Nothing of the request is repeated in the error: a plan holds the owner's own text.
                invoke.reject("unavailable")
            }
        }
    }
}
