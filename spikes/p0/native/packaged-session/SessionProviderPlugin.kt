package dev.klaxon.p0native

import android.app.Activity
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import dev.klaxon.p0session.KeystoreSessionStore
import dev.klaxon.p0session.KeystoreSessionStore.SignOutState
import org.json.JSONObject
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

abstract class SessionProviderPlugin(host: Activity) : Plugin(host) {
    private companion object {
        const val MAX_INPUT_BYTES = 4096
        const val MAX_RECORD_BYTES = 16 * 1024
        const val RETRY = "retry-required"
        // A provider call that never reached the server. It presented no token, so waiting is safe.
        const val OFFLINE = "offline"
        const val SIGNED_OUT = "signed-out"
        const val UNAVAILABLE = "unavailable"
        // Convex signs `iat` with its own clock. A phone a few seconds behind must not discard a
        // successor whose predecessor the issuer has already redeemed.
        const val MAX_ISSUER_CLOCK_LEAD_SECONDS = 30L

        // Tauri dispatches on the UI thread. One bounded, process-wide queue owns all slot work.
        val worker = ThreadPoolExecutor(1, 1, 0, TimeUnit.SECONDS, ArrayBlockingQueue(4)) { run ->
            Thread(run, "native-session-provider")
        }
        var revokeRequested = false
        // An Activity can be recreated before the first sign-out marker reaches disk.
        var revocationIntent: SignOutBinding? = null
    }

    private class Failure(val status: String) : Exception()

    private data class StoredGrant(val owner: String, val subject: String, val refresh: String) {
        fun encode(): ByteArray = JSONObject().put("owner", owner).put("subject", subject)
            .put("refresh", refresh).toString().toByteArray(Charsets.UTF_8)
    }

    private data class Grant(val stored: StoredGrant, val access: String, val expiresAt: Long)
    private data class Active(val recordDigest: ByteArray, val access: String, val expiresAt: Long)
    private data class SignOutBinding(val origin: String, val slot: String, val recordDigest: ByteArray)

    // Access is process-local. The sealed slot holds only the owner, subject, and refresh token.
    protected abstract val boundSignOut: Boolean
    protected abstract val origin: String
    protected abstract val slot: String
    protected abstract fun openStore(): KeystoreSessionStore
    protected abstract fun signInProvider(input: ByteArray): Array<String>?
    protected abstract fun refreshProvider(refresh: String): Array<String>?
    protected abstract fun signOutProvider(refresh: String): Boolean
    protected open val requireCurrentAccess = false
    private var active: Active? = null
    protected val originHash by lazy {
        digest(origin.toByteArray(Charsets.UTF_8)).joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }
    }

    private fun fail(status: String): Nothing = throw Failure(status)

    private fun JSONObject.requiredText(key: String): String =
        (get(key) as? String)?.takeIf { it.isNotBlank() } ?: fail(UNAVAILABLE)

    private fun JSONObject.requiredSeconds(key: String): Long = when (val value = get(key)) {
        is Int -> value.toLong()
        is Long -> value
        else -> fail(UNAVAILABLE)
    }

    private fun storedGrant(bytes: ByteArray): StoredGrant {
        require(bytes.size in 1..MAX_RECORD_BYTES)
        val record = JSONObject(bytes.toString(Charsets.UTF_8))
        require(record.length() == 3)
        return StoredGrant(record.requiredText("owner"), record.requiredText("subject"), record.requiredText("refresh"))
    }

    private fun grant(reply: Array<String>?): Grant? {
        if (reply?.size == 1) {
            when (reply[0]) {
                "no-session" -> return null
                RETRY -> fail(RETRY)
                OFFLINE -> fail(OFFLINE)
            }
        }
        if (reply?.size != 4 || reply[0] != "grant") fail(UNAVAILABLE)
        val (_, access, refresh, owner) = reply
        require(owner.isNotBlank() && refresh.isNotBlank() && access != refresh)
        val parts = access.split('.')
        require(parts.size == 3 && parts.all { part ->
            part.isNotEmpty() && part.all { it in 'A'..'Z' || it in 'a'..'z' || it in '0'..'9' || it == '-' || it == '_' }
        })
        // Convex verifies the signature. Bind this provider grant to its JWT session claims.
        val decoder = Base64.getUrlDecoder()
        val header = JSONObject(decoder.decode(parts[0]).toString(Charsets.UTF_8))
        require(header.requiredText("alg") != "none" && decoder.decode(parts[2]).isNotEmpty())
        val claims = JSONObject(decoder.decode(parts[1]).toString(Charsets.UTF_8))
        require(claims.requiredText("aud") == "convex-auth" && claims.requiredText("iss") == "$origin/components/auth")
        val issued = claims.requiredSeconds("iat")
        val expires = claims.requiredSeconds("exp")
        val now = now()
        require(issued > 0 && expires > issued && expires > now)
        if (requireCurrentAccess) require(issued <= now + MAX_ISSUER_CLOCK_LEAD_SECONDS)
        return Grant(StoredGrant(owner, claims.requiredText("sub"), refresh), access, expires)
    }

    private fun now(): Long = System.currentTimeMillis() / 1000

    private fun digest(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)

    private fun publish(store: KeystoreSessionStore, grant: Grant, initial: Boolean): Active {
        val bytes = grant.stored.encode()
        try {
            require(bytes.size in 1..MAX_RECORD_BYTES)
            val next = Active(digest(bytes), grant.access, grant.expiresAt)
            if (initial) store.seed(slot, bytes) else store.rotate(slot, bytes)
            return next
        } finally {
            bytes.fill(0)
        }
    }

    private fun ensureOpen(store: KeystoreSessionStore) {
        if (revokeRequested || (boundSignOut && revocationIntent != null)) fail(RETRY)
        if (signOutState(store, slot) != null) fail(RETRY)
    }

    private fun signOutState(store: KeystoreSessionStore, slot: String) =
        try { store.signOutState(slot) } catch (_: Exception) { fail(RETRY) }

    protected fun signInSession(
        invoke: Invoke,
        success: String,
        clearBinding: Boolean = false,
        input: () -> ByteArray?,
    ) = dispatch(invoke) {
        if (clearBinding) active = null
        val bytes = input()
        try {
            require(bytes == null || bytes.size in 1..MAX_INPUT_BYTES)
            val store = openStore()
            ensureOpen(store)
            require(store.recoverUnpublishedSeed(slot))
            active = null
            val granted = grant(signInProvider(bytes ?: fail(UNAVAILABLE))) ?: fail(UNAVAILABLE)
            active = publish(store, granted, initial = true)
            arrayOf(success)
        } finally {
            bytes?.fill(0)
        }
    }

    protected fun resumeSession(invoke: Invoke) = dispatch(invoke) {
        active = null
        val store = openStore()
        val state = signOutState(store, slot)
        if (state == SignOutState.ACKNOWLEDGED ||
            (boundSignOut && (state == SignOutState.PENDING || revocationIntent != null))) {
            try { finishRevocation(store, state) } catch (_: Exception) { fail(RETRY) }
            fail(SIGNED_OUT)
        }
        ensureOpen(store)
        if (store.recoverUnpublishedSeed(slot)) fail(SIGNED_OUT)
        active = refresh(store, readStored(store.read(slot)))
        arrayOf("authenticated")
    }

    private fun refresh(store: KeystoreSessionStore, current: StoredGrant): Active {
        val next = grant(refreshProvider(current.refresh))
        if (next == null) {
            store.persistSignOutState(slot, SignOutState.ACKNOWLEDGED)
            store.finishSignOut(slot)
            require(store.inventory(slot) == "no-key/no-file")
            fail(SIGNED_OUT)
        }
        require(next.stored.owner == current.owner && next.stored.subject == current.subject &&
            next.stored.refresh != current.refresh && next.access != current.refresh)
        return publish(store, next, initial = false)
    }

    private fun takeBoundGrant(store: KeystoreSessionStore): Pair<Active, StoredGrant> {
        val current = active ?: fail(SIGNED_OUT)
        active = null
        val bytes = store.read(slot) ?: fail(UNAVAILABLE)
        return try {
            require(digest(bytes).contentEquals(current.recordDigest))
            current to storedGrant(bytes)
        } finally {
            bytes.fill(0)
        }
    }

    // Run local data operations under the same sign-out and protected-slot checks as access.
    // Only a grant confirmed in this process can supply an owner, even after its bearer expires.
    protected fun withConfirmedOwner(invoke: Invoke, operation: (String) -> Array<String>) = dispatch(invoke) {
        val store = openStore()
        ensureOpen(store)
        val (current, stored) = takeBoundGrant(store)
        active = current
        operation(stored.owner)
    }

    protected fun accessGrant(
        invoke: Invoke,
        forceRefresh: Boolean,
        reply: (owner: String, access: String) -> Array<String> = { _, access -> arrayOf("access", access) },
    ) = dispatch(invoke) {
        val store = openStore()
        ensureOpen(store)
        val (current, stored) = takeBoundGrant(store)
        val next = if (forceRefresh || (requireCurrentAccess && current.expiresAt <= now())) refresh(store, stored) else current
        active = next
        // A validated slot can still rotate after its process-local bearer expires.
        if (next.expiresAt <= now()) fail(SIGNED_OUT)
        reply(stored.owner, next.access)
    }

    protected fun revokeSession(invoke: Invoke) = dispatch(invoke, RETRY) {
        if (!boundSignOut) {
            active = null
            revokeRequested = true
        }
        val store = openStore()
        val state = store.signOutState(slot)
        if (state == null && !(boundSignOut && revocationIntent != null)) {
            if (store.recoverUnpublishedSeed(slot)) {
                revokeRequested = false
                fail(SIGNED_OUT)
            }
            if (boundSignOut) {
                val (current, _) = takeBoundGrant(store)
                revocationIntent = SignOutBinding(origin, slot, current.recordDigest)
            }
        }
        revokeRequested = true
        finishRevocation(store, state)
        arrayOf("revoked")
    }

    private fun finishRevocation(store: KeystoreSessionStore, state: SignOutState?) {
        val intent = if (boundSignOut) revocationIntent else null
        if (intent != null && (slot != intent.slot || origin != intent.origin)) fail(RETRY)
        if (state != SignOutState.ACKNOWLEDGED) {
            val bound = intent?.let {
                val bytes = store.readForSignOut(slot) ?: fail(RETRY)
                try {
                    if (!digest(bytes).contentEquals(it.recordDigest)) fail(RETRY)
                    storedGrant(bytes)
                } finally {
                    bytes.fill(0)
                }
            }
            store.persistSignOutState(slot, SignOutState.PENDING)
            active = null
            revokeRequested = true
            val current = bound ?: readStored(store.readForSignOut(slot))
            if (!signOutProvider(current.refresh)) fail(RETRY)
            // The same persisted token must receive a definitive noSession before key deletion.
            if (!(refreshProvider(current.refresh)?.contentEquals(arrayOf("no-session")) ?: false)) fail(RETRY)
            store.persistSignOutState(slot, SignOutState.ACKNOWLEDGED)
        }
        active = null
        store.finishSignOut(slot)
        require(store.inventory(slot) == "no-key/no-file")
        if (boundSignOut) revocationIntent = null
        revokeRequested = false
    }

    private fun readStored(bytes: ByteArray?): StoredGrant {
        requireNotNull(bytes)
        return try {
            storedGrant(bytes)
        } finally {
            bytes.fill(0)
        }
    }

    private fun dispatch(invoke: Invoke, onFailure: String = UNAVAILABLE, operation: () -> Array<String>) {
        try {
            worker.execute {
                val reply = try {
                    operation()
                } catch (failure: Failure) {
                    arrayOf(failure.status)
                } catch (_: Exception) {
                    arrayOf(onFailure)
                }
                invoke.resolveObject(reply)
            }
        } catch (_: RejectedExecutionException) {
            invoke.resolveObject(arrayOf(RETRY))
        }
    }
}
