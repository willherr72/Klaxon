package dev.klaxon.v2.androiddevelopment

import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.os.Bundle
import dev.klaxon.v2.documents.WorkspaceDocuments
import dev.klaxon.v2.intents.PlannerIntents
import dev.klaxon.v2.notes.openMappedObsidianNote
import dev.klaxon.v2.intents.ShareArgs
import dev.klaxon.v2.intents.signalPlannerIntentReady
import android.webkit.WebView
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import dev.klaxon.p0native.LocalProviderPlugin
import java.lang.ref.WeakReference

private const val LOOPBACK_APP_ID = "dev.klaxon.v2.androiddevelopment"

@TauriPlugin
class DevelopmentProviderPlugin(private val activity: android.app.Activity) : LocalProviderPlugin(activity) {
    private external fun standaloneBuild(): Boolean
    override val standalone = standaloneBuild()

    @Command
    fun pendingCapture(invoke: Invoke) = withConfirmedOwner(invoke) { owner ->
        val args = invoke.getArgs()
        arrayOf(AndroidPendingCapture.access(activity, developmentStoreName(AndroidPendingCapture.BASE_SLOT),
            owner, args.getString("action"),
            args.getString("scope"), args.opt("entry") as? String, args.opt("operationId") as? String))
    }
}

class MainActivity : TauriActivity() {
    internal val workspaceDocuments = WorkspaceDocuments(this)
    internal val reminders by lazy {
        if (BuildConfig.APPLICATION_ID == LOOPBACK_APP_ID) PlannerReminderSession(this) else null
    }

    private var plannerView: WeakReference<WebView>? = null
    private var connectivity: ConnectivityManager? = null
    private val networkChanges = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = runOnUiThread { updateWebViewNetwork() }
        override fun onLost(network: Network) = runOnUiThread { updateWebViewNetwork() }
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        plannerView = WeakReference(webView)
        // The loopback fixture can use ADB reverse while Android has no default network.
        if (BuildConfig.APPLICATION_ID == LOOPBACK_APP_ID) return
        if (connectivity == null) {
            connectivity = try {
                getSystemService(ConnectivityManager::class.java)?.also { it.registerDefaultNetworkCallback(networkChanges) }
            } catch (_: RuntimeException) { null }
        }
        updateWebViewNetwork()
    }

    private fun updateWebViewNetwork() {
        val view = plannerView?.get() ?: return
        // An old loss notification can arrive after a new network became the default.
        val available = try { connectivity?.activeNetwork != null } catch (_: RuntimeException) { false }
        view.setNetworkAvailable(available)
    }

    override fun onResume() {
        super.onResume()
        reminders?.resume()
    }

    override fun onPause() {
        reminders?.pause()
        super.onPause()
    }

    override fun onDestroy() {
        plannerView?.clear()
        plannerView = null
        try { connectivity?.unregisterNetworkCallback(networkChanges) } catch (_: RuntimeException) { }
        connectivity = null
        reminders?.destroy()
        super.onDestroy()
    }

    internal val inbox = PlannerIntents("klaxon-dev") { plannerView?.get()?.signalPlannerIntentReady() }

    override fun onCreate(savedInstanceState: Bundle?) {
        inbox.onCreate(intent, savedInstanceState)
        super.onCreate(savedInstanceState)
    }

    override fun onNewIntent(intent: Intent) {
        inbox.receive(intent, cold = false)
        super.onNewIntent(intent)
    }
}

@InvokeArg
class ReminderArgs {
    lateinit var action: String
    var lease: String? = null
    var workspace: String? = null
    var user: String? = null
    var token: String? = null
    var challenge: String? = null
    var observation: String? = null
    var sequence: Long = 0
}

@TauriPlugin
class SharePlugin(private val host: android.app.Activity) : Plugin(host) {
    @Command
    fun saveWorkspaceDocument(invoke: Invoke) = (host as MainActivity).workspaceDocuments.save(invoke)

    @Command
    fun openObsidianNote(invoke: Invoke) = openMappedObsidianNote(host, invoke)

    @Command
    fun endReminderSession(invoke: Invoke) {
        host.runOnUiThread {
            (host as MainActivity).reminders?.close()
            invoke.resolveObject(emptyArray<String>())
        }
    }

    @Command
    fun reminders(invoke: Invoke) {
        val session = (host as MainActivity).reminders ?: return invoke.reject("Reminder session unavailable")
        val args = invoke.parseArgs(ReminderArgs::class.java)
        host.runOnUiThread {
            try {
                invoke.resolveObject(session.control(
                    args.action, args.lease, args.workspace, args.user, args.token,
                    args.challenge, args.observation, args.sequence))
            } catch (_: Exception) {
                invoke.reject("Reminder session unavailable")
            }
        }
    }

    @Command
    fun takeTaskLink(invoke: Invoke) {
        val args = invoke.parseArgs(ShareArgs::class.java)
        invoke.resolveObject((host as MainActivity).inbox.taskLinks.take(args.accept))
    }

    @Command
    fun take(invoke: Invoke) {
        val args = invoke.parseArgs(ShareArgs::class.java)
        invoke.resolveObject((host as MainActivity).inbox.shared.take(args.accept, args.scope))
    }
}
