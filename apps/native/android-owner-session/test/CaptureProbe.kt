package dev.klaxon.v2.capture

import android.app.Activity

// Record calls at the session boundary. Android instrumentation exercises the real encrypted store.
object ProtectedCapture {
    const val BASE_SLOT = "planner-pending-capture-v1"
    val calls = mutableListOf<List<String?>>()
    fun access(host: Activity, expectedAppId: String, slot: String, owner: String, action: String, scope: String,
               entry: String?, operationId: String?): String {
        calls.add(listOf(expectedAppId, slot, owner, action, scope, entry, operationId))
        return "null"
    }
}
