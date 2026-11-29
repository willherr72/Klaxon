package dev.klaxon.v2.intents

import android.content.Intent
import android.net.Uri

fun main() {
    var signals = 0
    val inbox = PlannerIntents("klaxon-dev") { signals++ }
    fun text(value: String) = Intent(Intent.ACTION_SEND).setType("text/plain")
        .putExtra(Intent.EXTRA_TEXT, value)
    fun link(value: String) = Intent(Intent.ACTION_VIEW, Uri.parse(value))

    inbox.onCreate(text("cold"), null)
    check(signals == 0 && inbox.shared.take(true, "team").single() == "cold")
    val warm = text("warm")
    inbox.receive(warm, cold = false)
    check(signals == 1 && warm.action == Intent.ACTION_MAIN && warm.extras == null)
    inbox.receive(text("occupied"), cold = false)
    inbox.receive(text("html").setType("text/html"), cold = false)
    val task = "klaxon-dev://task/example"
    inbox.receive(link(task), cold = false)
    check(signals == 1 && inbox.shared.take(true, "team").single() == "warm")
    check(inbox.taskLinks.take(true).isEmpty())
    inbox.receive(link("other://task/example"), cold = false)
    check(signals == 1)
    inbox.receive(link(task), cold = false)
    check(signals == 2 && inbox.taskLinks.take(true).single() == task)
    check(inbox.taskLinks.take(true).isEmpty())
    println("New warm shares and task links signal once after queuing")
}
