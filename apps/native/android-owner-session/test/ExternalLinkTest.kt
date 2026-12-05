package dev.klaxon.v2.links

import android.content.Intent

fun main() {
    val address = "https://github.com/willherr72/Klaxon/pull/43?tab=files#diff"
    val intent = checkNotNull(externalLinkIntent(address))
    check(intent.action == Intent.ACTION_VIEW && intent.dataString == address)
    check(intent.categories == setOf(Intent.CATEGORY_BROWSABLE) && intent.getPackage() == null && intent.component == null)
    check(intent.extras == null && intent.selector == null && intent.clipData == null)
    for (invalid in listOf(
        "",
        "http://example.com/",
        "http://tauri.localhost/",
        "javascript:alert(1)",
        "intent://scan/#Intent;scheme=https;package=com.example;end",
        "file:///sdcard/Download/x.html",
        "content://media/external/file/1",
        "obsidian://klaxon-open?vault=A&file=B.md",
        "HTTPS://example.com/",
        "https://",
        "https:///path",
        "https://user@example.com/",
        "https://example.com/a b",
        "https://example.com/\n",
        "https://example.com/" + "a".repeat(4096),
    )) check(externalLinkIntent(invalid) == null) { invalid }
    println("Outside links become a browsable VIEW of the exact https address; other shapes are rejected")
}
