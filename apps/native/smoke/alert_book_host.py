"""Run the Android alert book tests on this computer, with the JSON library the Android build packages."""

import os
from pathlib import Path
import subprocess
import tempfile


def main():
    source = Path(__file__).resolve().parents[1] / "android-owner-session/alerts"
    gradle = Path(os.environ.get("GRADLE_USER_HOME") or Path.home() / ".gradle")
    modules = gradle / "caches/modules-2/files-2.1/com.fasterxml.jackson.core"
    version = "2.15.3"  # Pinned by Tauri's Android build.
    jars = []
    for artifact in ("jackson-annotations", "jackson-core", "jackson-databind"):
        matches = list((modules / artifact / version).glob(f"*/{artifact}-{version}.jar"))
        if len(matches) != 1:
            raise SystemExit(f"Expected one cached {artifact} {version} jar after an Android build.")
        jars.append(str(matches[0]))

    java_home = os.environ.get("JAVA_HOME")
    java_bin = Path(java_home) / "bin" if java_home else Path()
    with tempfile.TemporaryDirectory(prefix="klaxon-alert-classes-") as classes:
        subprocess.run([
            str(java_bin / "javac"), "--release", "17", "-Xlint:all", "-Werror",
            "-classpath", os.pathsep.join(jars), "-d", classes,
            source / "AlertBook.java", source / "AlertStore.java", source / "test/AlertBookTest.java",
        ], check=True)
        subprocess.run([
            str(java_bin / "java"), "-ea", "-classpath", os.pathsep.join([classes, *jars]), "dev.klaxon.v2.alerts.AlertBookTest",
        ], check=True)


if __name__ == "__main__":
    main()
