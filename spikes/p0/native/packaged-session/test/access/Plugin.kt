package app.tauri.plugin

import android.app.Activity
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

open class Plugin(host: Activity)

class Invoke(private val args: String = "{}") {
    fun getRawArgs() = args
    fun getArgs() = org.json.JSONObject(args)
    private val result = CompletableFuture<List<String>>()
    fun resolveObject(reply: Array<String>) { result.complete(reply.toList()) }
    fun await() = result.get(5, TimeUnit.SECONDS)
}
