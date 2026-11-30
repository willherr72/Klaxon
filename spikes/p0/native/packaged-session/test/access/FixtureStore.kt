package dev.klaxon.p0session

import android.app.Activity

// In-memory stand-in for the Android Keystore boundary. Each read owns its byte array.
open class KeystoreSessionStore(host: Activity) {
    enum class SignOutState { PENDING, ACKNOWLEDGED }
    companion object {
        val records = mutableMapOf<String, ByteArray>()
        val markers = mutableMapOf<String, SignOutState>()
        var failNextMarkerWrite = false
    }
    fun seed(slot: String, bytes: ByteArray) { check(slot !in records); records[slot] = bytes.copyOf() }
    fun rotate(slot: String, bytes: ByteArray) { check(slot in records); records[slot] = bytes.copyOf() }
    fun read(slot: String) = records[slot]?.copyOf()
    fun readForSignOut(slot: String) = read(slot)
    fun recoverUnpublishedSeed(slot: String) = slot !in records
    fun signOutState(slot: String) = markers[slot]
    fun persistSignOutState(slot: String, state: SignOutState) {
        if (failNextMarkerWrite) {
            failNextMarkerWrite = false
            throw java.io.IOException()
        }
        markers[slot] = state
    }
    fun finishSignOut(slot: String) { records.remove(slot); markers.remove(slot) }
    fun inventory(slot: String) = if (slot in records) "key/file" else "no-key/no-file"
}

typealias FixtureStore = KeystoreSessionStore
