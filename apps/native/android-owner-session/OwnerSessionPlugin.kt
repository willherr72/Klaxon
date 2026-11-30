package dev.klaxon.v2.ownersession

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import dev.klaxon.p0native.SessionProviderPlugin
import dev.klaxon.p0session.KeystoreSessionStore
import dev.klaxon.v2.capture.ProtectedCapture
import dev.klaxon.v2.ownercandidate.BuildConfig
import org.json.JSONObject

@TauriPlugin
class OwnerSessionPlugin(private val host: Activity) : SessionProviderPlugin(host) {
    private external fun providerOrigin(): String?
    private external fun providerSignIn(input: ByteArray): Array<String>?
    private external fun providerRefresh(refresh: String): Array<String>?
    private external fun providerSignOut(refresh: String): Boolean

    override val boundSignOut = true
    override val requireCurrentAccess = true
    override val origin by lazy {
        val pin = requireNotNull(providerOrigin())
        require(Regex("""https://[a-z0-9]+(?:-[a-z0-9]+)*\.convex\.cloud""").matches(pin))
        require(pin.removePrefix("https://").substringBefore('.').length <= 63)
        pin
    }
    override val slot by lazy { "owner-session-v1-$originHash" }
    override fun openStore() = KeystoreSessionStore(host)
    override fun signInProvider(input: ByteArray) = providerSignIn(input)
    override fun refreshProvider(refresh: String) = providerRefresh(refresh)
    override fun signOutProvider(refresh: String) = providerSignOut(refresh)

    @Command
    fun signInEntered(invoke: Invoke) = signInSession(invoke, "authenticated", clearBinding = true) {
        val raw = invoke.getRawArgs()
        require(raw.length <= 4096)
        val args = JSONObject(raw)
        require(args.length() == 2 && listOf("username", "password").all { (args.opt(it) as? String)?.isNotBlank() == true })
        raw.toByteArray(Charsets.UTF_8)
    }

    @Command
    fun pendingCapture(invoke: Invoke) = withConfirmedOwner(invoke) { owner ->
        val args = invoke.getArgs()
        arrayOf(ProtectedCapture.access(host, BuildConfig.APPLICATION_ID, "${ProtectedCapture.BASE_SLOT}-$originHash",
            owner, args.getString("action"), args.getString("scope"), args.opt("entry") as? String,
            args.opt("operationId") as? String))
    }

    @Command
    fun resume(invoke: Invoke) = resumeSession(invoke)

    @Command
    fun sessionOwner(invoke: Invoke) = accessGrant(invoke, forceRefresh = false) { owner, _ -> arrayOf("owner", owner) }

    @Command
    fun access(invoke: Invoke) = accessGrant(invoke, forceRefresh = false)

    @Command
    fun refreshAccess(invoke: Invoke) = accessGrant(invoke, forceRefresh = true)

    @Command
    fun revoke(invoke: Invoke) = revokeSession(invoke)
}
