package dev.klaxon.v2.ownercandidate

import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import java.io.File

internal const val PLANNER_ID = "com.klaxon.planner"
private val updateName = Regex("""klaxon-([0-9]+\.[0-9]+\.[0-9]+)-arm64\.apk""")

internal fun plannerApk(cache: File, filename: String): File {
    require(updateName.matches(filename))
    val file = File(cache.canonicalFile, "planner-updates/$filename")
    require(file.canonicalFile == file && file.isFile)
    return file
}

internal class PlannerPackage(
    private val name: String,
    private val version: String?,
    private val code: Long,
    private val signer: Signature?,
) {
    fun canReplace(installed: PlannerPackage, filename: String): Boolean =
        name == PLANNER_ID && installed.name == PLANNER_ID &&
            version != null && version == updateName.matchEntire(filename)?.groupValues?.get(1) &&
            code > installed.code && signer != null && signer == installed.signer
}

// The release uses one signer. On API 28+ compare the current signing certificate,
// never an older certificate from the rotation history.
@Suppress("DEPRECATION")
private fun PackageInfo.identity(): PlannerPackage =
    if (Build.VERSION.SDK_INT >= 28) {
        PlannerPackage(packageName, versionName, longVersionCode, signingInfo?.apkContentsSigners?.singleOrNull())
    } else {
        PlannerPackage(packageName, versionName, versionCode.toLong(), signatures?.singleOrNull())
    }

@Suppress("DEPRECATION")
internal fun verifyPlannerUpdate(pm: PackageManager, file: File) {
    val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
    val installed = pm.getPackageInfo(PLANNER_ID, flags).identity()
    val update = requireNotNull(pm.getPackageArchiveInfo(file.path, flags)).identity()
    require(update.canReplace(installed, file.name))
}

internal fun plannerUpdateIntent(uri: Uri?): Intent {
    if (uri == null) {
        return Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$PLANNER_ID"))
    }
    require(uri.scheme == "content" && uri.authority == "$PLANNER_ID.fileprovider")
    return Intent(Intent.ACTION_VIEW)
        .setDataAndType(uri, "application/vnd.android.package-archive")
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
}
