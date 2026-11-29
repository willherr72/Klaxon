package dev.klaxon.v2.intents

internal class ShareSlot(private val clock: () -> Long) {
    private data class Delivery(val text: String, val received: Long, val scope: String?, val initialCold: Boolean)
    private var pending: Delivery? = null
    private var armed = false
    private var armedScope: String? = null
    private var coldAllowed = true

    @Synchronized
    fun offer(text: String, cold: Boolean): Boolean {
        val now = clock()
        val queued = (armed || (cold && coldAllowed)) && fresh(now) == null
        if (queued) {
            pending = Delivery(text, now, armedScope, initialCold = cold && coldAllowed && !armed)
        }
        coldAllowed = false
        return queued
    }

    private fun fresh(now: Long) = pending?.takeIf { now - it.received < 30_000 }

    @Synchronized
    fun take(accept: Boolean, scope: String? = null): Array<String> {
        val delivery = fresh(clock())
        pending = null
        coldAllowed = false
        armed = accept
        armedScope = if (accept) scope else null
        // A cold delivery waits for the first confirmed workspace. A warm delivery
        // retains the workspace that armed it even if the renderer reloads.
        return if (accept && delivery != null && (delivery.initialCold || delivery.scope == scope)) {
            arrayOf(delivery.text)
        } else emptyArray()
    }
}
