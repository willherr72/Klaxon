package dev.klaxon.p0native

import android.app.Activity
import app.tauri.plugin.Invoke
import dev.klaxon.p0session.KeystoreSessionStore as FixtureStore
import java.io.File
import java.util.Base64
import kotlin.system.exitProcess

// The host compilation resolves the plugin's unqualified System clock here.
object System {
    var seconds = 100L
    fun currentTimeMillis() = seconds * 1000
}

private const val SLOT = "localprovider"
var origin = "http://127.0.0.1:3210"
private const val SEED = """{"owner":"owner","subject":"session","refresh":"seed"}"""
private var exchange: (String) -> Array<String> = { error("unexpected provider exchange") }
fun refresh(token: String) = exchange(token)
private var revocations = 0
fun signOut(token: String): Boolean {
    revocations++
    return token == "first-grant"
}

private var entered: (ByteArray, Boolean) -> Array<String> = { _, _ -> error("unexpected sign-in") }
fun signIn(input: ByteArray, standalone: Boolean) = entered(input, standalone)

private fun grant(refresh: String, expiry: Long, owner: String = "owner", subject: String = "session"): Array<String> {
    fun part(text: String) = Base64.getUrlEncoder().withoutPadding().encodeToString(text.toByteArray())
    val header = part("""{"alg":"RS256"}""")
    val claims = part("""{"aud":"convex-auth","iss":"$origin/components/auth","sub":"$subject","iat":90,"exp":$expiry}""")
    return arrayOf("grant", "$header.$claims.Zg", refresh, owner)
}

private fun expect(command: (Invoke) -> Unit, vararg expected: String) {
    val result = Invoke().also(command).await()
    check(result == expected.toList()) { "expected ${expected.first()}, received ${result.first()}" }
}

private fun standaloneTests(cache: File) {
    origin = "http://127.0.0.1:3230"
    val slot = "localprovider-standalone"
    val credentials = """{"username":"sample","password":"offline sample password"}"""
    fun launch() = object : LocalProviderPlugin(Activity(cache)) { override val standalone = true }
    fun enter(plugin: LocalProviderPlugin, expected: String) {
        check(Invoke(credentials).also(plugin::signInEntered).await() == listOf(expected))
    }
    val first = launch()
    expect(first::resume, "signed-out")
    expect(first::sessionOwner, "signed-out")
    val fixtureInput = File(cache, "p0-local-input.json").apply { writeText("{}") }
    expect(first::signIn, "unavailable")
    check(fixtureInput.isFile)
    enter(LocalProviderPlugin(Activity(cache)), "unavailable")
    entered = { bytes, standalone ->
        check(standalone && bytes.decodeToString() == credentials)
        arrayOf("unavailable")
    }
    enter(first, "unavailable")
    check(slot !in FixtureStore.records)
    entered = { _, _ -> grant("seed", 140, owner = "provider-owner") }
    enter(first, "fixture-ready")
    entered = { _, _ -> error("attempted to replace a protected account") }
    enter(first, "unavailable")
    expect(first::sessionOwner, "owner", "provider-owner")
    val restarted = launch()
    expect(restarted::sessionOwner, "signed-out")
    expect(restarted::revoke, "signed-out")
    check(slot !in FixtureStore.markers)
    exchange = { check(it == "seed"); grant("first-grant", 140, owner = "provider-owner") }
    expect(restarted::resume, "authenticated")
    expect(restarted::sessionOwner, "owner", "provider-owner")
    val current = grant("first-grant", 140, owner = "provider-owner")
    expect(restarted::reminderAccess, "access", "provider-owner", current[1])
    exchange = { arrayOf("retry-required") }
    FixtureStore.failNextMarkerWrite = true
    expect(restarted::revoke, "retry-required")
    check(slot !in FixtureStore.markers)
    expect(restarted::sessionOwner, "retry-required")
    expect(restarted::reminderAccess, "retry-required")
    val sameProcess = launch()
    val original = FixtureStore.records.getValue(slot)
    val initialRevocations = revocations
    for (replacement in listOf(null, "damaged", SEED)) {
        if (replacement == null) FixtureStore.records.remove(slot)
        else FixtureStore.records[slot] = replacement.toByteArray()
        expect(sameProcess::resume, "retry-required")
        expect(sameProcess::revoke, "retry-required")
        check(slot !in FixtureStore.markers && revocations == initialRevocations)
        expect(sameProcess::sessionOwner, "retry-required")
        enter(sameProcess, "retry-required")
    }
    FixtureStore.records[slot] = original
    expect(sameProcess::resume, "retry-required")
    check(FixtureStore.markers[slot] == FixtureStore.SignOutState.PENDING)
    val pending = launch()
    expect(pending::resume, "retry-required")
    expect(pending::sessionOwner, "retry-required")
    enter(pending, "retry-required")
    exchange = { check(it == "first-grant"); arrayOf("no-session") }
    expect(pending::resume, "signed-out")
    check(slot !in FixtureStore.records && slot !in FixtureStore.markers)
    expect(pending::sessionOwner, "signed-out")
    entered = { _, _ -> grant("different", 140, owner = "second-owner") }
    enter(pending, "fixture-ready")
    expect(pending::sessionOwner, "owner", "second-owner")
    FixtureStore.markers[slot] = FixtureStore.SignOutState.ACKNOWLEDGED
    exchange = { error("acknowledged revocation contacted provider") }
    expect(launch()::resume, "signed-out")
    check(slot !in FixtureStore.records && slot !in FixtureStore.markers && fixtureInput.delete())
}

private fun standaloneOriginTests(cache: File) {
    fun launch() = object : LocalProviderPlugin(Activity(cache)) {
        override val standalone = true
        fun captureSlot() = developmentStoreName("planner-pending-capture-v1")
    }
    check(launch().captureSlot() == "planner-pending-capture-v1")
    origin = "https://first-synthetic.convex.cloud"
    val firstOrigin = origin
    val first = launch()
    val firstCapture = first.captureSlot()
    entered = { _, _ -> grant("first-grant", 140) }
    val credentials = """{"username":"sample","password":"synthetic"}"""
    check(Invoke(credentials).also(first::signInEntered).await() == listOf("fixture-ready"))
    val firstSlot = FixtureStore.records.keys.single { it != SLOT }
    check(firstSlot != "localprovider-standalone") { "hosted grant used the loopback slot" }
    FixtureStore.markers[firstSlot] = FixtureStore.SignOutState.PENDING
    val before = revocations
    exchange = { error("unexpected cross-origin refresh") }
    origin = "https://second-synthetic.convex.cloud"
    val second = launch()
    check(second.captureSlot() != firstCapture)
    expect(second::resume, "signed-out")
    expect(second::revoke, "signed-out")
    check(revocations == before && FixtureStore.markers.containsKey(firstSlot))
    check(Invoke(credentials).also(second::signInEntered).await() == listOf("fixture-ready"))
    val secondSlot = FixtureStore.records.keys.single { it != SLOT && it != firstSlot }
    origin = firstOrigin
    check(launch().captureSlot() == firstCapture)
    exchange = { check(it == "first-grant"); arrayOf("no-session") }
    expect(launch()::resume, "signed-out")
    check(revocations == before + 1 && firstSlot !in FixtureStore.records && secondSlot in FixtureStore.records)
}

private class OwnerProbe(cache: File) : LocalProviderPlugin(Activity(cache)) {
    fun owner(invoke: Invoke) = withConfirmedOwner(invoke) { arrayOf(it) }
}

private fun atExpiry(cache: File): OwnerProbe {
    System.seconds = 100
    FixtureStore.records[SLOT] = SEED.toByteArray()
    val first = grant("first-grant", 101)
    exchange = { check(it == "seed"); first }
    val plugin = OwnerProbe(cache)
    expect(plugin::resume, "authenticated")
    exchange = { error("cached access contacted provider") }
    expect(plugin::access, "access", first[1])
    System.seconds = 101
    expect(plugin::access, "signed-out")
    return plugin
}

private fun runTests(cache: File) {
    val plugin = atExpiry(cache)
    expect(plugin::owner, "owner")
    expect(OwnerProbe(cache)::owner, "signed-out")
    val next = grant("second-grant", 150)
    expect(LocalProviderPlugin(Activity(cache))::refreshAccess, "signed-out")
    exchange = { check(it == "first-grant"); next }
    expect(plugin::refreshAccess, "access", next[1])
    exchange = { error("cached access contacted provider") }
    expect(plugin::access, "access", next[1])

    val revoked = atExpiry(cache)
    exchange = { check(it == "first-grant"); arrayOf("no-session") }
    expect(revoked::revoke, "revoked")
    expect(revoked::owner, "signed-out")
    expect(revoked::refreshAccess, "signed-out")
    check(SLOT !in FixtureStore.records)

    val terminal = atExpiry(cache)
    exchange = { check(it == "first-grant"); arrayOf("no-session") }
    expect(terminal::refreshAccess, "signed-out")
    expect(terminal::owner, "signed-out")
    expect(terminal::refreshAccess, "signed-out")
    check(SLOT !in FixtureStore.records)

    val invalidReplies = listOf(
        grant("second", 150, owner = "other"),
        grant("second", 150, subject = "other"),
        grant("second", 101),
    )
    for (reply in invalidReplies) {
        val session = atExpiry(cache)
        val record = FixtureStore.records.getValue(SLOT).copyOf()
        exchange = { check(it == "first-grant"); reply }
        expect(session::refreshAccess, "unavailable")
        check(record.contentEquals(FixtureStore.records[SLOT]))
        expect(session::refreshAccess, "signed-out")
    }

    for (replacement in listOf(null, "corrupt record", SEED)) {
        val session = atExpiry(cache)
        val original = FixtureStore.records.getValue(SLOT)
        if (replacement == null) FixtureStore.records.remove(SLOT)
        else FixtureStore.records[SLOT] = replacement.toByteArray()
        var contactedProvider = false
        exchange = { contactedProvider = true; next }
        expect(session::refreshAccess, "unavailable")
        FixtureStore.records[SLOT] = original
        expect(session::refreshAccess, "signed-out")
        check(!contactedProvider)
    }

    val replaced = atExpiry(cache)
    val original = FixtureStore.records.getValue(SLOT)
    FixtureStore.records[SLOT] = SEED.toByteArray()
    expect(replaced::owner, "unavailable")
    FixtureStore.records[SLOT] = original
    expect(replaced::owner, "signed-out")

    val pending = atExpiry(cache)
    FixtureStore.markers[SLOT] = FixtureStore.SignOutState.PENDING
    expect(pending::owner, "retry-required")
    expect(pending::refreshAccess, "retry-required")
    expect(pending::access, "retry-required")
}

fun main(args: Array<String>) {
    java.lang.System.load(args[0])
    // The real plugin owns a process-wide worker, as it does in the app.
    try {
        runTests(File(args[1]))
        standaloneTests(File(args[1]))
        standaloneOriginTests(File(args[1]))
        println("Android packaged provider expiry, standalone sign-in, owner binding and revocation cases passed")
    } catch (e: Throwable) {
        e.printStackTrace()
        exitProcess(1)
    }
    exitProcess(0)
}
