package dev.klaxon.v2.intents

fun main() {
    var now = 0L
    val slot = ShareSlot { now }
    val scopeA = """["owner","workspace-a","team"]"""
    val scopeB = """["owner","workspace-b","personal"]"""
    fun take(scope: String) = slot.take(true, scope).singleOrNull()

    val queued = ShareSlot { now }
    check(!queued.offer("unarmed", cold = false))
    check(queued.take(true, scopeA).isEmpty())
    check(queued.offer("first", cold = false)) { "A new warm delivery needs a renderer signal" }
    check(!queued.offer("second", cold = false)) { "Occupied slots must not signal a second delivery" }
    check(queued.take(true, scopeA).single() == "first")

    slot.offer("cold", cold = true)
    check(take(scopeA) == "cold")
    check(take(scopeA) == null)
    slot.offer("team draft", cold = false)
    check(take(scopeB) == null) { "Warm capture crossed workspaces" }
    check(take(scopeA) == null)
    slot.offer("team again", cold = false)
    check(take(scopeA) == "team again")
    check(take(scopeB) == null)
    slot.offer("personal", cold = false)
    check(take(scopeB) == "personal")
    slot.offer("signed out", cold = false)
    check(slot.take(false).isEmpty())
    slot.offer("late before login", cold = false)
    check(take(scopeB) == null)
    slot.offer("expired", cold = false)
    now += 30_000
    check(take(scopeB) == null)

    val development = ShareSlot { now }
    development.offer("legacy cold", cold = true)
    check(development.take(true).single() == "legacy cold")
    development.offer("legacy warm", cold = false)
    check(development.take(true).single() == "legacy warm")
    development.offer("unscoped warm before update", cold = false)
    check(development.take(true, scopeA).isEmpty()) { "Legacy warm share crossed into a scoped workspace" }
    check(development.take(true, scopeA).isEmpty())
    println("Cold, warm, workspace switch, sign-out, expiry and Development mailbox checks passed")
}
