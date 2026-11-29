package dev.klaxon.p0native

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import dev.klaxon.p0session.FixtureStore
import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS

/** Debug-only session adapter for the isolated provider fixture. */
@TauriPlugin
open class LocalProviderPlugin(private val host: Activity) : SessionProviderPlugin(host) {
    private companion object {
        const val LOOPBACK_ORIGIN = "http://127.0.0.1:3210"
        const val LOOPBACK_SLOT = "localprovider"
        const val MAX_INPUT_BYTES = 4096
    }

    protected open val standalone = false
    override val boundSignOut get() = standalone
    override val origin by lazy { requireNotNull(providerOrigin()) }
    // Retain grants and captures created by existing standalone loopback installations.
    protected fun developmentStoreName(base: String): String =
        if (origin == "http://127.0.0.1:3230") base else "$base-$originHash"

    override val slot by lazy {
        if (standalone) {
            developmentStoreName("localprovider-standalone")
        } else if (origin == LOOPBACK_ORIGIN) {
            LOOPBACK_SLOT
        } else {
            // Keep sealed refresh grants separate across provider builds of this Android app.
            "localprovider-hosted-$originHash"
        }
    }

    private external fun providerOrigin(): String?
    private external fun providerSignIn(input: ByteArray, standalone: Boolean): Array<String>?
    private external fun providerRefresh(refresh: String): Array<String>?
    private external fun providerSignOut(refresh: String): Boolean

    private fun consumeSignInInput(): ByteArray? {
        val path = File(host.cacheDir, "p0-local-input.json").toPath()
        if (Files.notExists(path, NOFOLLOW_LINKS)) return null
        val buffer = ByteArray(MAX_INPUT_BYTES + 1)
        try {
            require(Files.isRegularFile(path, NOFOLLOW_LINKS))
            return Files.newInputStream(path, NOFOLLOW_LINKS).use { file ->
                var size = 0
                while (size < buffer.size) {
                    val count = file.read(buffer, size, buffer.size - size)
                    if (count < 0) break
                    size += count
                }
                require(size in 1..MAX_INPUT_BYTES)
                buffer.copyOf(size)
            }
        } finally {
            buffer.fill(0)
            Files.deleteIfExists(path)
        }
    }

    override fun openStore() = FixtureStore(host)
    override fun signInProvider(input: ByteArray) = providerSignIn(input, standalone)
    override fun refreshProvider(refresh: String) = providerRefresh(refresh)
    override fun signOutProvider(refresh: String) = providerSignOut(refresh)

    @Command
    fun signIn(invoke: Invoke) = signInSession(invoke, "fixture-ready") {
        check(!standalone)
        consumeSignInInput()
    }

    @Command
    fun signInEntered(invoke: Invoke) = signInSession(invoke, "fixture-ready") {
        check(standalone)
        invoke.getRawArgs().toByteArray(Charsets.UTF_8)
    }

    @Command
    fun resume(invoke: Invoke) = resumeSession(invoke)

    @Command
    fun sessionOwner(invoke: Invoke) = withConfirmedOwner(invoke) { arrayOf("owner", it) }

    @Command
    fun access(invoke: Invoke) = accessGrant(invoke, forceRefresh = false)

    @Command
    fun refreshAccess(invoke: Invoke) = accessGrant(invoke, forceRefresh = true)

    @Command
    fun reminderAccess(invoke: Invoke) = accessGrant(invoke, forceRefresh = false) { owner, access -> arrayOf("access", owner, access) }

    @Command
    fun revoke(invoke: Invoke) = revokeSession(invoke)
}
