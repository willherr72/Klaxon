package dev.klaxon.v2.ownersession

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.plugin.Invoke
import dev.klaxon.p0session.KeystoreSessionStore
import dev.klaxon.p0native.System
import dev.klaxon.v2.capture.ProtectedCapture
import java.io.File
import java.util.Base64
import kotlin.system.exitProcess

private const val PIN = "https://offline-candidate.convex.cloud"
var origin = PIN
private const val credentials = """{"username":"entered","password":"synthetic password"}"""
private var signIns = 0
private val refreshes = mutableListOf<String>()
private val revocations = mutableListOf<String>()
private var nextRefresh = arrayOf("retry-required")
private var grantIssuer = PIN

private fun grant(refresh: String, expiry: Long = 150, owner: String = "returned-owner", sub: String = "session"): Array<String> {
    fun part(text: String) = Base64.getUrlEncoder().withoutPadding().encodeToString(text.toByteArray())
    val header = part("""{"alg":"RS256"}""")
    val claims = part("""{"aud":"convex-auth","iss":"$grantIssuer/components/auth","sub":"$sub","iat":90,"exp":$expiry}""")
    return arrayOf("grant", "$header.$claims.Zg", refresh, owner)
}

fun signIn(bytes: ByteArray): Array<String> {
    signIns++
    check(bytes.decodeToString() == credentials)
    return grant("initial-refresh")
}
fun refresh(token: String): Array<String> {
    refreshes.add(token)
    return nextRefresh
}
fun signOut(token: String): Boolean = revocations.add(token)

private fun expect(command: (Invoke) -> Unit, vararg expected: String, args: String = "{}") {
    val reply = Invoke(args).also(command).await()
    check(reply == expected.toList()) { "expected ${expected.first()}, received ${reply.first()}" }
}

private fun checkCommands(cache: File, applicationId: String) {
    val commands = OwnerSessionPlugin::class.java.methods.filter { it.isAnnotationPresent(Command::class.java) }
    check(commands.map { it.name }.toSet() == setOf("signInEntered", "sessionOwner", "resume", "access", "refreshAccess", "revoke", "pendingCapture"))    fun launch() = OwnerSessionPlugin(Activity(cache))
    val file = File(cache, "p0-local-input.json").apply { writeText("fixture sentinel") }
    val invalid = listOf("{}", """{"username":" ","password":"valid"}""", """{"username":1,"password":"valid"}""",
        """{"username":"entered","password":"synthetic password","owner":null}""",
        """{"username":"entered","password":"synthetic password","origin":"$PIN"}""",
        """{"username":"entered","password":"${"x".repeat(4096)}"}""")
    val scope = """{"userId":"returned-owner","workspaceId":"workspace","workspacePublicId":"workspace-public"}"""
    val operationId = "f2b18a92-c814-4524-9f51-a27cd633c88f"
    val entry = """{"operationId":"$operationId","publicId":"a733027f-aa6e-4017-a500-e6b08367e659","body":"Reviewed text"}"""
    fun captureArgs(action: String) = org.json.JSONObject().put("action", action).put("scope", scope).also {
        if (action == "save") it.put("entry", entry)
        if (action == "clear") it.put("operationId", operationId)
    }.toString()
    val first = launch()
    expect(first::pendingCapture, "signed-out", args = captureArgs("save"))
    check(ProtectedCapture.calls.isEmpty())
    expect(first::resume, "signed-out")
    invalid.forEach { expect(first::signInEntered, "unavailable", args = it) }
    check(signIns == 0 && file.readText() == "fixture sentinel")
    for (bad in listOf("http://127.0.0.1:3230", "$PIN/", "$PIN:443", "https://BAD.convex.cloud",
                       "https://user@offline.convex.cloud", "https://${"x".repeat(64)}.convex.cloud")) {
        origin = bad
        expect(launch()::signInEntered, "unavailable", args = credentials)
    }
    check(signIns == 0)
    origin = PIN
    grantIssuer = "https://other.convex.cloud"
    expect(launch()::signInEntered, "unavailable", args = credentials)
    check(KeystoreSessionStore.records.isEmpty())
    grantIssuer = PIN
    expect(first::signInEntered, "authenticated", args = credentials)
    val slot = KeystoreSessionStore.records.keys.single()
    check(slot.startsWith("owner-session-v1-"))
    origin = "https://other.convex.cloud"
    expect(launch()::resume, "signed-out")
    expect(launch()::revoke, "signed-out")
    origin = PIN
    val saved = KeystoreSessionStore.records.getValue(slot).copyOf()
    expect(first::sessionOwner, "owner", "returned-owner")
    expect(first::access, "access", grant("initial-refresh")[1])
    check(refreshes.isEmpty())
    expect(launch()::revoke, "signed-out")
    check(revocations.isEmpty())
    val before = signIns
    expect(first::signInEntered, "unavailable", args = credentials)
    expect(first::sessionOwner, "signed-out")
    check(signIns == before && saved.contentEquals(KeystoreSessionStore.records[slot]))

    nextRefresh = grant("second-refresh", 160)
    expect(first::resume, "authenticated")
    expect(first::signInEntered, "unavailable", args = invalid[1])
    expect(first::access, "signed-out")
    nextRefresh = grant("third-refresh", 160)
    expect(first::resume, "authenticated")
    System.seconds = 160
    // Local Capture relies on the still-bound protected grant even when its current bearer has expired.
    val callsBeforeCapture = refreshes.size
    expect(first::pendingCapture, "null", args = captureArgs("save"))
    val digest = java.security.MessageDigest.getInstance("SHA-256").digest(PIN.toByteArray())
        .joinToString("") { "%02x".format(it) }
    val bound = listOf(applicationId, "planner-pending-capture-v1-$digest", "returned-owner")
    expect(first::pendingCapture, "null", args = captureArgs("read"))
    expect(first::pendingCapture, "null", args = captureArgs("clear"))
    check(ProtectedCapture.calls == listOf(
        bound + listOf("save", scope, entry, null),
        bound + listOf("read", scope, null, null),
        bound + listOf("clear", scope, null, operationId),
    ))
    check(refreshes.size == callsBeforeCapture)
    nextRefresh = grant("fourth-refresh", 200)
    expect(first::sessionOwner, "owner", "returned-owner")
    check(refreshes == listOf("initial-refresh", "second-refresh", "third-refresh"))
    nextRefresh = grant("fifth-refresh", 200)
    expect(first::refreshAccess, "access", nextRefresh[1])
    var current = KeystoreSessionStore.records.getValue(slot).copyOf()
    // A different protected record invalidates an already-confirmed binding.
    KeystoreSessionStore.records[slot] = saved
    expect(first::revoke, "retry-required")
    check(revocations.isEmpty() && KeystoreSessionStore.markers.isEmpty())
    KeystoreSessionStore.records[slot] = current
    nextRefresh = grant("replacement-probe", 200)
    expect(first::resume, "authenticated")
    current = KeystoreSessionStore.records.getValue(slot).copyOf()
    KeystoreSessionStore.records[slot] = saved
    expect(first::pendingCapture, "unavailable", args = captureArgs("save"))
    check(ProtectedCapture.calls.size == 3)
    KeystoreSessionStore.records[slot] = current
    expect(first::sessionOwner, "signed-out")
    nextRefresh = grant("different-owner-refresh", 200, owner = "other")
    expect(first::resume, "unavailable")
    check(current.contentEquals(KeystoreSessionStore.records[slot]))
    // A refresh that never reached the issuer presented no token. The planner may wait and resume the same grant.
    nextRefresh = arrayOf("offline")
    expect(first::resume, "offline")
    check(refreshes.last() == "replacement-probe" && current.contentEquals(KeystoreSessionStore.records[slot]))
    check(KeystoreSessionStore.markers.isEmpty())
    nextRefresh = grant("current-refresh", 200)
    expect(first::resume, "authenticated")

    // The issuer has already redeemed the saved refresh token when its successor arrives. A device clock
    // slightly behind the issuer must still keep that successor instead of dropping the rotated session.
    System.seconds = 89
    nextRefresh = grant("skewed-refresh", 200)
    expect(first::refreshAccess, "access", nextRefresh[1])
    check(refreshes.last() == "current-refresh")
    nextRefresh = grant("interim-refresh", 200)
    expect(first::resume, "authenticated")
    check(refreshes.last() == "skewed-refresh")
    // A clock far behind the issuer is still refused before the successor can be published.
    System.seconds = 59
    val skewed = KeystoreSessionStore.records.getValue(slot).copyOf()
    nextRefresh = grant("distant-refresh", 200)
    expect(first::resume, "unavailable")
    check(refreshes.last() == "interim-refresh" && skewed.contentEquals(KeystoreSessionStore.records[slot]))
    System.seconds = 100
    nextRefresh = grant("current-refresh", 200)
    expect(first::resume, "authenticated")

    KeystoreSessionStore.failNextMarkerWrite = true
    expect(first::revoke, "retry-required")
    check(revocations.isEmpty() && KeystoreSessionStore.markers.isEmpty())
    val original = KeystoreSessionStore.records.getValue(slot)
    KeystoreSessionStore.records[slot] = saved
    expect(launch()::resume, "retry-required")
    expect(launch()::revoke, "retry-required")
    check(revocations.isEmpty())
    KeystoreSessionStore.records[slot] = original
    nextRefresh = arrayOf("retry-required")
    expect(launch()::resume, "retry-required")
    check(revocations.single() == "current-refresh" && refreshes.last() == "current-refresh")
    check(KeystoreSessionStore.markers[slot] == KeystoreSessionStore.SignOutState.PENDING)
    val pending = launch()
    expect(pending::sessionOwner, "retry-required")
    expect(pending::access, "retry-required")
    expect(pending::pendingCapture, "retry-required", args = captureArgs("save"))
    check(ProtectedCapture.calls.size == 3)
    expect(pending::signInEntered, "retry-required", args = credentials)
    check(signIns == before)
    nextRefresh = arrayOf("no-session")
    expect(pending::resume, "signed-out")
    check(KeystoreSessionStore.records.isEmpty() && KeystoreSessionStore.markers.isEmpty())
    check(revocations == listOf("current-refresh", "current-refresh") && refreshes.last() == "current-refresh")
    // A persisted acknowledgment after process death requires only local cleanup.
    KeystoreSessionStore.records[slot] = original
    KeystoreSessionStore.markers[slot] = KeystoreSessionStore.SignOutState.ACKNOWLEDGED
    val calls = revocations.size + refreshes.size
    expect(launch()::resume, "signed-out")
    check(revocations.size + refreshes.size == calls && KeystoreSessionStore.records.isEmpty())
    // Reconstruct a pending slot without any remaining in-process sign-out binding.
    KeystoreSessionStore.markers[slot] = KeystoreSessionStore.SignOutState.PENDING
    val cold = launch()
    expect(cold::resume, "retry-required") // missing grant keeps the reservation
    check(revocations.size + refreshes.size == calls && KeystoreSessionStore.markers.containsKey(slot))
    KeystoreSessionStore.records[slot] = original
    expect(cold::signInEntered, "retry-required", args = credentials)
    nextRefresh = grant("still-active", 200)
    expect(cold::resume, "retry-required") // acknowledgment alone cannot delete the grant
    check(KeystoreSessionStore.records.containsKey(slot) && revocations.last() == "current-refresh")
    nextRefresh = arrayOf("no-session")
    expect(cold::resume, "signed-out")
    check(refreshes.last() == "current-refresh" && KeystoreSessionStore.records.isEmpty())
    check(KeystoreSessionStore.markers.isEmpty() && file.readText() == "fixture sentinel")

    // Two installations over the same package data can authenticate identical owner and workspace IDs.
    // Switching the compiled pin must select distinct protected session and capture slots.
    System.seconds = 100
    val callsBefore = refreshes.size
    fun signInAfterUpgrade(pin: String): String {
        origin = pin
        grantIssuer = pin
        val upgraded = launch()
        expect(upgraded::resume, "signed-out")
        expect(upgraded::signInEntered, "authenticated", args = credentials)
        expect(upgraded::pendingCapture, "null", args = captureArgs("read"))
        val capture = ProtectedCapture.calls.last()
        check(capture[0] == applicationId && capture[2] == "returned-owner")
        return checkNotNull(capture[1])
    }
    val captureA = signInAfterUpgrade(PIN)
    val captureB = signInAfterUpgrade("https://other.convex.cloud")
    check(captureA != captureB && KeystoreSessionStore.records.size == 2 && refreshes.size == callsBefore)
    origin = PIN
    grantIssuer = PIN
    nextRefresh = grant("post-upgrade-refresh")
    val restored = launch()
    expect(restored::resume, "authenticated")
    expect(restored::pendingCapture, "null", args = captureArgs("read"))
    check(ProtectedCapture.calls.last()[1] == captureA)
}

fun main(args: Array<String>) {
    java.lang.System.load(args[0])
    try {
        checkCommands(File(args[1]), args[2])
        println("Android owner-session command, origin, rotation, scoped pending Capture and revocation checks passed")
    } catch (failure: Throwable) {
        failure.printStackTrace()
        exitProcess(1)
    }
    exitProcess(0)
}
