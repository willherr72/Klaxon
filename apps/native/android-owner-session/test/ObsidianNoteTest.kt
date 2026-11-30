package dev.klaxon.v2.notes

import android.content.Intent

fun main() {
    val uri = "obsidian://klaxon-open?vault=Lab%20%26%20Notes&file=Docs%2F%E6%97%A5%E6%9C%AC%23%25.md"
    val intent = checkNotNull(mappedNoteIntent(uri))
    check(intent.action == Intent.ACTION_VIEW && intent.getPackage() == "md.obsidian")
    check(intent.dataString == uri && intent.flags == 0)
    check(intent.extras == null && intent.selector == null && intent.clipData == null)
    for (invalid in listOf(
        "https://example.invalid/?vault=Work&file=A.md",
        "obsidian://open?vault=Work&file=A.md",
        "obsidian://klaxon-open:80?vault=Work&file=A.md",
        "obsidian://else@klaxon-open?vault=Work&file=A.md",
        "obsidian://klaxon-open/other?vault=Work&file=A.md",
        "obsidian://klaxon-open?vault=Work&file=A.md#fragment",
        "obsidian://klaxon-open?vault=&file=A.md",
        "obsidian://klaxon-open?vault=Work&file=",
        "obsidian://klaxon-open?vault=Work&file=A.md&file=B.md",
        "obsidian://klaxon-open?vault=Work&file=A.md&action=create",
        "obsidian://klaxon-open?vault=Work&file=" + "a".repeat(4103),
    )) check(mappedNoteIntent(invalid) == null)
    println("Mapped Android VIEW preserves the encoded note, fixes the recipient, and rejects other URI shapes")
}
