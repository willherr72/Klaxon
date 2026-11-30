"""Run the packaged Android provider commands offline with a host JDK, Android Studio and C compiler."""

import argparse
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    options = argparse.ArgumentParser()
    options.add_argument("--owner-session", action="store_true")
    options.add_argument("--side-by-side", action="store_true")
    args = options.parse_args()
    owner = args.owner_session
    if args.side_by_side and not owner:
        options.error("--side-by-side requires --owner-session")
    app_id = "com.klaxon.planner" if args.side_by_side else "dev.klaxon.v2.ownercandidate.doffline_candidate"
    tests = Path(__file__).resolve().parent
    packaged = tests.parents[1]
    repo = packaged.parents[3]
    candidate = repo / "apps/native/android-owner-session"
    studio = Path(os.environ.get("ANDROID_STUDIO_HOME", "C:/Program Files/Android/Android Studio"))
    kotlin = studio / "plugins/Kotlin/kotlinc"
    jdk = Path(os.environ["JAVA_HOME"])
    java = studio / "jbr/bin/java"
    json = studio / "plugins/design-tools/lib/layoutlib.jar"
    platform = {"win32": "win32", "linux": "linux", "darwin": "darwin"}[sys.platform]
    adapter = candidate / "OwnerSessionPlugin.kt" if owner else packaged / "LocalProviderPlugin.kt"
    cases = candidate / "test" if owner else tests
    entry = "dev.klaxon.v2.ownersession.OwnerSessionTestKt" if owner else "dev.klaxon.p0native.AccessTestKt"
    doubles = [tests / name for name in ("Activity.kt", "Annotations.kt", "Plugin.kt", "FixtureStore.kt")]
    suite = [cases / "OwnerSessionTest.kt", cases / "Clock.kt"] if owner else [tests / "AccessTest.kt"]
    with tempfile.TemporaryDirectory(prefix="klaxon-access-test-") as tmp:
        work = Path(tmp)
        library = work / {"win32": "provider.dll", "linux": "provider.so", "darwin": "provider.dylib"}[platform]
        subprocess.run([os.environ.get("CC", "gcc"), "-shared", "-fPIC", "-I", jdk / "include",
                        "-I", jdk / "include" / platform, cases / "provider.c", "-o", library], check=True)
        if owner:
            config = work / "BuildConfig.kt"
            config.write_text('package dev.klaxon.v2.ownercandidate\nobject BuildConfig { const val APPLICATION_ID = "' + app_id + '" }')
            suite.extend([config, cases / "CaptureProbe.kt"])
        jar = work / "tests.jar"
        subprocess.run([java, "-Dkotlin.home=" + str(kotlin), "-cp", kotlin / "lib/*",
                        "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler", "-classpath", json, "-d", jar,
                        packaged / "SessionProviderPlugin.kt", adapter, *doubles, *suite], check=True)
        classpath = os.pathsep.join(map(str, (jar, kotlin / "lib/kotlin-stdlib.jar", json)))
        subprocess.run([java, "--enable-native-access=ALL-UNNAMED", "-cp", classpath,
                        entry, library, work, *([app_id] if owner else [])], check=True)


if __name__ == "__main__":
    main()
