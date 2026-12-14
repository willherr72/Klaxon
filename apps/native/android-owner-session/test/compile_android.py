"""Compile the candidate source set and emit standalone release-mode DEX using only cached tools."""

import os
from pathlib import Path
import subprocess
import tempfile
import tomllib


def main():
    candidate = Path(__file__).resolve().parents[1]
    repo = candidate.parents[2]
    spike = repo / "spikes/p0/native"
    studio = Path(os.environ.get("ANDROID_STUDIO_HOME", "C:/Program Files/Android/Android Studio"))
    kotlin = studio / "plugins/Kotlin/kotlinc"
    jdk = studio / "jbr/bin"
    sdk = Path(os.environ.get("ANDROID_HOME") or Path(os.environ["LOCALAPPDATA"]) / "Android/Sdk")
    android = sdk / "platforms/android-36/android.jar"
    d8 = sdk / "build-tools/36.0.0/lib/d8.jar"
    cargo = Path(os.environ.get("CARGO_HOME") or Path.home() / ".cargo")
    lock = tomllib.loads((repo / "apps/native/src-tauri/Cargo.lock").read_text())
    tauri = next(p["version"] for p in lock["package"] if p["name"] == "tauri")
    candidates = list((cargo / "registry/src").glob(
        f"*/tauri-{tauri}/mobile/android/build/intermediates/compile_library_classes_jar/*/*/classes.jar"))
    if not candidates:
        raise SystemExit("Expected a cached Tauri Android API jar for the locked version")
    api = candidates[0]
    with tempfile.TemporaryDirectory(prefix="klaxon-owner-dex-") as tmp:
        work = Path(tmp)
        classes = work / "classes"
        classes.mkdir()
        store = spike / "android-session/src/main/java/dev/klaxon/p0session"
        config = work / "BuildConfig.java"
        config.write_text('package dev.klaxon.v2.ownercandidate; public final class BuildConfig { public static final String APPLICATION_ID = "dev.klaxon.v2.ownercandidate.doffline_compile"; }')
        subprocess.run([jdk / "javac", "--release", "17", "-Xlint:-options", "-classpath", android, "-d", classes,
                        config, candidate.parent / "android-development/ProtectedCapture.java",
                        store / "KeystoreSessionStore.java"], check=True)
        dependencies = os.pathsep.join(map(str, (classes, android, api)))
        compiler = [jdk / "java", "-Dkotlin.home=" + str(kotlin), "-cp", kotlin / "lib/*",
                    "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler", "-classpath", dependencies]
        slots = work / "share-slot-test.jar"
        subprocess.run([*compiler, "-d", slots, candidate.parent / "android-development/ShareSlot.kt",
                        candidate / "test/ShareSlotTest.kt"], check=True)
        subprocess.run([jdk / "java", "-cp", os.pathsep.join(map(str, (slots, kotlin / "lib/kotlin-stdlib.jar"))),
                        "dev.klaxon.v2.intents.ShareSlotTestKt"], check=True)
        notes = work / "note-test.jar"
        subprocess.run([*compiler, "-d", notes, candidate.parent / "android-development/ObsidianNote.kt",
                        candidate / "test/ObsidianNoteTest.kt"], check=True)
        layoutlib = studio / "plugins/design-tools/lib/layoutlib.jar"
        subprocess.run([jdk / "java", "-cp", os.pathsep.join(map(str, (notes, layoutlib, api, kotlin / "lib/kotlin-stdlib.jar"))),
                        "dev.klaxon.v2.notes.ObsidianNoteTestKt"], check=True)
        links = work / "link-test.jar"
        subprocess.run([*compiler, "-d", links, candidate / "ExternalLink.kt", candidate / "test/ExternalLinkTest.kt"], check=True)
        subprocess.run([jdk / "java", "-cp", os.pathsep.join(map(str, (links, layoutlib, api, kotlin / "lib/kotlin-stdlib.jar"))),
                        "dev.klaxon.v2.links.ExternalLinkTestKt"], check=True)
        updates = work / "update-test.jar"
        subprocess.run([*compiler, "-d", updates, candidate / "PlannerUpdate.kt", candidate / "test/PlannerUpdateTest.kt"], check=True)
        subprocess.run([jdk / "java", "-cp", os.pathsep.join(map(str, (updates, layoutlib, kotlin / "lib/kotlin-stdlib.jar"))),
                        "dev.klaxon.v2.ownercandidate.PlannerUpdateTestKt"], check=True)
        intents = work / "intents-test.jar"
        subprocess.run([*compiler, "-d", intents, candidate.parent / "android-development/PlannerIntents.kt",
                        candidate.parent / "android-development/ShareSlot.kt", candidate / "test/PlannerIntentsTest.kt"], check=True)
        layout_api = studio / "plugins/android/lib/layoutlib-api.jar"
        subprocess.run([jdk / "java", "-cp", os.pathsep.join(map(str, (intents, layoutlib, layout_api, api, kotlin / "lib/kotlin-stdlib.jar"))),
                        "dev.klaxon.v2.intents.PlannerIntentsTestKt"], check=True)
        # Emit Kotlin classes to a different directory so javac's nested enum remains on its classpath.
        adapter = work / "owner.jar"
        common = spike / "packaged-session/SessionProviderPlugin.kt"
        subprocess.run([*compiler, "-d", adapter, common, candidate / "OwnerSessionPlugin.kt"], check=True)
        storage = work / "store.jar"
        subprocess.run([jdk / "jar", "cf", storage, "-C", classes, "."], check=True)
        dex = work / "owner-dex.zip"
        subprocess.run([jdk / "java", "-cp", d8, "com.android.tools.r8.D8", "--release", "--min-api", "26",
                        "--lib", android, "--classpath", api, "--classpath", kotlin / "lib/kotlin-stdlib.jar",
                        "--output", dex, storage, adapter], check=True)
        # Also compile the Development store wrapper and adapters with their generated application ID.
        config.write_text('package dev.klaxon.v2.androiddevelopment; public final class BuildConfig { public static final String APPLICATION_ID = "dev.klaxon.v2.androiddevelopment"; }')
        subprocess.run([jdk / "javac", "--release", "8", "-Xlint:-options", "-classpath", dependencies, "-d", classes,
                        config, store / "FixtureStore.java",
                        candidate.parent / "android-development/AndroidPendingCapture.java"], check=True)
        subprocess.run([*compiler, "-d", work / "development.jar", common, common.with_name("LocalProviderPlugin.kt"),
                        common.with_name("SessionPlugin.kt")], check=True)
        print("Candidate Android API 36 and Tauri " + tauri + " compile and release-mode D8 passed (min API 26)")
        print("Development provider and session sources compiled with the same Android and Tauri APIs")

if __name__ == "__main__":
    main()
