package dev.klaxon.v2.ownercandidate

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.content.FileProvider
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
import kotlin.concurrent.thread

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
    fun installUpdate(invoke: Invoke) {
        val args = invoke.getArgs()
        val filename = args.opt("filename") as? String
        if (host.packageName != PLANNER_ID || args.length() != 1 || filename == null) return invoke.reject("install")
        // Reading the archive and checking its signing certificate can take time.
        thread(name = "planner-update") {
            try {
                val apk = plannerApk(host.cacheDir, filename)
                val pm = host.packageManager
                verifyPlannerUpdate(pm, apk)
                val allowed = pm.canRequestPackageInstalls()
                val uri = if (allowed) FileProvider.getUriForFile(host, "$PLANNER_ID.fileprovider", apk) else null
                val intent = plannerUpdateIntent(uri)
                if (allowed) {
                    // Give only a system installer access to this one APK.
                    val flags = PackageManager.MATCH_DEFAULT_ONLY or PackageManager.MATCH_SYSTEM_ONLY
                    val installer = pm.queryIntentActivities(intent, flags).first { it.activityInfo.exported }.activityInfo
                    intent.setClassName(installer.packageName, installer.name)
                }
                host.runOnUiThread {
                    try {
                        host.startActivity(intent)
                        invoke.resolveObject(if (allowed) emptyArray<String>() else arrayOf("permission"))
                    } catch (_: RuntimeException) {
                        invoke.reject("install")
                    }
                }
            } catch (_: Exception) {
                invoke.reject("install")
            }
        }
    }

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
