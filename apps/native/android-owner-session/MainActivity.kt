package dev.klaxon.v2.ownercandidate

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import dev.klaxon.v2.alerts.Alerts
import dev.klaxon.v2.documents.WorkspaceDocuments
import dev.klaxon.v2.intents.PlannerIntents
import dev.klaxon.v2.intents.ShareArgs
import dev.klaxon.v2.intents.TextShareActivity
import dev.klaxon.v2.intents.signalPlannerIntentReady
import dev.klaxon.v2.links.openExternalLink
import dev.klaxon.v2.notes.openMappedObsidianNote
import java.lang.ref.WeakReference

class MainActivity : TauriActivity() {
    internal val workspaceDocuments = WorkspaceDocuments(this)
    private var plannerView: WeakReference<WebView>? = null
    internal val inbox by lazy {
        PlannerIntents(getString(R.string.klaxon_task_scheme)) { plannerView?.get()?.signalPlannerIntentReady() }
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        plannerView = WeakReference(webView)
        Alerts.attach(webView)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        // A tap on a reminder's notification: the planner, once signed in, shows that reminder.
        if (savedInstanceState == null) Alerts.opened(this, intent)
        inbox.onCreate(intent, savedInstanceState)
        super.onCreate(savedInstanceState)
    }

    override fun onNewIntent(intent: Intent) {
        Alerts.opened(this, intent)
        inbox.receive(intent, cold = false)
        super.onNewIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        // What Android allows may have changed in its settings, and something may have come due meanwhile.
        Alerts.resumed(this)
    }
}

class ShareActivity : TextShareActivity(MainActivity::class.java)

@TauriPlugin
class OwnerIntentsPlugin(private val host: Activity) : Plugin(host) {
    @Command
    fun saveWorkspaceDocument(invoke: Invoke) = (host as MainActivity).workspaceDocuments.save(invoke)

    @Command
    fun take(invoke: Invoke) {
        val args = invoke.parseArgs(ShareArgs::class.java)
        val shared = (host as MainActivity).inbox.shared
        if (args.accept && args.scope.isNullOrBlank()) {
            shared.take(false)
            return invoke.reject("Missing capture workspace")
        }
        invoke.resolveObject(shared.take(args.accept, args.scope))
    }

    @Command
    fun takeTaskLink(invoke: Invoke) {
        val args = invoke.parseArgs(ShareArgs::class.java)
        invoke.resolveObject((host as MainActivity).inbox.taskLinks.take(args.accept))
    }
}

@TauriPlugin
class OwnerNotePlugin(private val host: Activity) : Plugin(host) {
    @Command
    fun openObsidianNote(invoke: Invoke) = openMappedObsidianNote(host, invoke)

    // An outside https:// link from the planner, in the system browser.
    @Command
    fun openExternal(invoke: Invoke) = openExternalLink(host, invoke)
}
