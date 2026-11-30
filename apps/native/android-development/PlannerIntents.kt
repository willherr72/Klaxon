package dev.klaxon.v2.intents

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.webkit.WebView
import app.tauri.annotation.InvokeArg

internal fun WebView.signalPlannerIntentReady() {
    evaluateJavascript(
        "if (window.top === window && location.origin === 'http://tauri.localhost') " +
            "window.dispatchEvent(new Event('klaxon-android-intent-ready'))",
        null,
    )
}

internal class PlannerIntents(private val taskScheme: String, private val onWarmDelivery: () -> Unit) {
    val taskLinks = ShareSlot(SystemClock::elapsedRealtime)
    val shared = ShareSlot(SystemClock::elapsedRealtime)

    fun onCreate(intent: Intent, state: Bundle?) {
        if (state == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) {
            receive(intent, cold = true)
        }
    }

    fun receive(intent: Intent, cold: Boolean) {
        val queued = when (intent.action) {
            Intent.ACTION_SEND -> plainSharedText(intent)?.let { shared.offer(it, cold) }
            Intent.ACTION_VIEW -> intent.dataString?.takeIf {
                it.length <= 2400 && it.startsWith("$taskScheme://task/")
            }?.let { taskLinks.offer(it, cold) }
            else -> return
        }
        // The delivery belongs to this Activity instance. Do not replay it from task history.
        intent.action = Intent.ACTION_MAIN
        intent.replaceExtras(null as Bundle?)
        intent.clipData = null
        intent.setDataAndType(null, null)
        if (!cold && queued == true) onWarmDelivery()
    }
}

internal fun plainSharedText(intent: Intent): String? = runCatching {
    if (intent.action != Intent.ACTION_SEND || intent.type != "text/plain" || intent.data != null ||
        intent.hasExtra(Intent.EXTRA_STREAM) || intent.hasExtra(Intent.EXTRA_HTML_TEXT)
    ) return@runCatching null
    val clip = intent.clipData
    if (clip != null && (0 until clip.itemCount).any { index ->
        val item = clip.getItemAt(index)
        item.uri != null || item.intent != null
    }) return@runCatching null
    intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
        ?.takeIf { it.length <= 32_768 && it.isNotBlank() }
}.getOrNull()

@InvokeArg
class ShareArgs {
    var accept: Boolean = false
    var scope: String? = null
}

abstract class TextShareActivity(private val planner: Class<out Activity>) : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) {
            plainSharedText(intent)?.let { text ->
                // A chooser opened for a result can put its target in the sender's task.
                // Deliver validated plain text to the planner's own task.
                startActivity(Intent(this, planner).apply {
                    action = Intent.ACTION_SEND
                    type = "text/plain"
                    putExtra(Intent.EXTRA_TEXT, text)
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                })
            }
        }
        finish()
    }
}
