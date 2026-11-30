package com.klaxon.app

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.system.Os
import android.widget.Toast
import java.io.File
import java.io.InputStream

// Receivers in this process share one scratch file. A later delivery can
// reuse it even if the process stopped in the middle of the previous copy.
@Synchronized
internal fun receiveRestoreInbox(
  dataDir: File,
  publish: (File, File) -> Unit = { from, to -> Os.rename(from.path, to.path) },
  openInput: () -> InputStream?
) {
  val inbox = File(dataDir, "restore-inbox.klaxonbak")
  val pending = File(dataDir, "restore-inbox.tmp")
  try {
    openInput().use { input ->
      if (input == null) throw IllegalStateException("no stream")
      pending.outputStream().use { out -> input.copyTo(out) }
    }
    publish(pending, inbox)
  } finally {
    pending.delete()
  }
}

/**
 * Receives a `.klaxonbak` opened or shared "with Klaxon" and parks it in
 * the app's private dir as the restore inbox. The Settings restore flow
 * picks it up from there — no file picker involved.
 *
 * This exists because the dialog plugin's Android picker resolves null
 * without showing UI on this device (activity-result plumbing vs the
 * singleTask main activity, most likely). Routing through an intent
 * reuses the pattern ShareActivity has already proven on this hardware.
 */
class RestoreActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    val uri: Uri? = when (intent?.action) {
      Intent.ACTION_VIEW -> intent.data
      Intent.ACTION_SEND ->
        @Suppress("DEPRECATION")
        intent.getParcelableExtra(Intent.EXTRA_STREAM)
      else -> null
    }

    if (uri == null) {
      toast("Nothing to restore")
      finish()
      return
    }

    val ok = try {
      receiveRestoreInbox(applicationContext.dataDir) {
        contentResolver.openInputStream(uri)
      }
      true
    } catch (t: Throwable) {
      false
    }

    toast(
      if (ok) "Backup received — open Klaxon → Settings → Restore backup"
      else "Couldn't read that file"
    )
    finish()
  }

  private fun toast(msg: String) {
    Toast.makeText(applicationContext, msg, Toast.LENGTH_LONG).show()
  }
}
