package com.klaxon.app

import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class RestoreInboxTest {
  @get:Rule val folder = TemporaryFolder()
  private val inbox get() = File(folder.root, "restore-inbox.klaxonbak")
  // The host JVM supplies the same-directory atomic move in place of Android's Os.rename.
  private val publish: (File, File) -> Unit = { from, to ->
    Files.move(from.toPath(), to.toPath(), ATOMIC_MOVE)
  }

  @Test fun interruptedCopyKeepsThePreviousArchive() {
    inbox.writeText("previous archive")
    var observedDuringCopy = ""
    val interrupted = object : InputStream() {
      var sentPrefix = false
      override fun read(): Int = throw AssertionError("expected bulk read")
      override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (sentPrefix) {
          observedDuringCopy = inbox.readText()
          throw IOException("interrupted")
        }
        buffer[offset] = 42
        sentPrefix = true
        return 1
      }
    }
    assertThrows(IOException::class.java) { receiveRestoreInbox(folder.root, publish) { interrupted } }
    assertEquals("previous archive", observedDuringCopy)
    assertEquals("previous archive", inbox.readText())
    assertArrayEquals(arrayOf(inbox), folder.root.listFiles())
  }

  @Test fun firstDeliveryAppearsOnlyAfterClose() {
    File(folder.root, "restore-inbox.tmp").writeText("bytes from an interrupted copy")
    var visibleAtClose = true
    val source = object : ByteArrayInputStream("first archive".toByteArray()) {
      override fun close() { visibleAtClose = inbox.exists() }
    }
    receiveRestoreInbox(folder.root, publish) { source }
    assertFalse(visibleAtClose)
    assertEquals("first archive", inbox.readText())
    receiveRestoreInbox(folder.root, publish) { "replacement".byteInputStream() }
    assertEquals("replacement", inbox.readText())
  }

  @Test fun closeOrPublishFailureRetainsPreviousArchive() {
    inbox.writeText("previous archive")
    val source = object : ByteArrayInputStream("new bytes".toByteArray()) {
      override fun close() { throw IOException("close failed") }
    }
    assertThrows(IOException::class.java) { receiveRestoreInbox(folder.root, publish) { source } }
    assertEquals("previous archive", inbox.readText())
    assertThrows(IOException::class.java) {
      receiveRestoreInbox(folder.root, { _, _ -> throw IOException("rename failed") }) {
        "new bytes".byteInputStream()
      }
    }
    assertEquals("previous archive", inbox.readText())
    assertArrayEquals(arrayOf(inbox), folder.root.listFiles())
  }
}
