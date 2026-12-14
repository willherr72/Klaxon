package dev.klaxon.v2.ownercandidate

import android.content.Intent
import android.content.pm.Signature
import android.net.Uri
import android.provider.Settings
import java.nio.file.Files

fun main() {
    val filename = "klaxon-2.0.23-arm64.apk"
    val cache = Files.createTempDirectory("planner-update-").toFile().canonicalFile
    try {
        val dir = cache.resolve("planner-updates").apply { mkdir() }
        val file = dir.resolve(filename).apply { writeText("fixture") }
        check(plannerApk(cache, filename) == file)
        for (name in listOf("../$filename", file.path, "$filename.tmp", "klaxon-2.0.23-x86.apk", "klaxon-2.0.24-arm64.apk")) {
            check(runCatching { plannerApk(cache, name) }.isFailure)
        }
    } finally {
        cache.deleteRecursively()
    }

    val signer = Signature(byteArrayOf(1, 2, 3))
    fun apk(id: String = PLANNER_ID, version: String? = "2.0.23", code: Long = 2000023, cert: Signature? = signer) =
        PlannerPackage(id, version, code, cert)
    val installed = apk(version = "2.0.22", code = 2000022)
    check(apk(cert = Signature(byteArrayOf(1, 2, 3))).canReplace(installed, filename))
    for (invalid in listOf(apk(id = "com.klaxon.app"), apk(version = null), apk(version = "2.0.24"),
        apk(code = 2000022), apk(code = 2000021), apk(cert = null), apk(cert = Signature(byteArrayOf(4))))) {
        check(!invalid.canReplace(installed, filename))
    }
    check(!apk().canReplace(apk(id = "dev.klaxon.v2.ownercandidate", code = 1), filename))
    check(!apk(cert = null).canReplace(apk(code = 1, cert = null), filename))

    val settings = plannerUpdateIntent(null)
    check(settings.action == Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES)
    check(settings.dataString == "package:com.klaxon.planner" && settings.flags == 0)
    val uri = Uri.parse("content://com.klaxon.planner.fileprovider/updates/$filename")
    val install = plannerUpdateIntent(uri)
    check(install.action == Intent.ACTION_VIEW && install.data == uri)
    check(install.type == "application/vnd.android.package-archive")
    check(install.flags == Intent.FLAG_GRANT_READ_URI_PERMISSION && install.clipData == null)
    for (invalid in listOf("file:///tmp/$filename", "content://other/updates/$filename")) {
        check(runCatching { plannerUpdateIntent(Uri.parse(invalid)) }.isFailure)
    }
    println("Only a newer Planner APK with the current signer can be offered to Android")
}
