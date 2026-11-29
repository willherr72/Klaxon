"""Run the Android Development reminder model tests with the packaged Tauri dependencies."""

import os
from pathlib import Path
import subprocess
import tempfile


def main():
    source = Path(__file__).resolve().parents[1] / "android-development"
    gradle = Path(os.environ.get("GRADLE_USER_HOME") or Path.home() / ".gradle")
    modules = gradle / "caches/modules-2/files-2.1/com.fasterxml.jackson.core"
    version = "2.15.3"  # Pinned by Tauri's Android build.
    jars = []
    for artifact in ("jackson-annotations", "jackson-core", "jackson-databind"):
        matches = list((modules / artifact / version).glob(f"*/{artifact}-{version}.jar"))
        if len(matches) != 1:
            raise SystemExit(f"Expected one cached {artifact} {version} jar after the Android build.")
        jars.append(str(matches[0]))

    java_home = os.environ.get("JAVA_HOME")
    java_bin = Path(java_home) / "bin" if java_home else Path()
    with tempfile.TemporaryDirectory(prefix="klaxon-reminder-classes-") as classes:
        subprocess.run([
            str(java_bin / "javac"), "--release", "17", "-Xlint:all", "-Werror",
            "-classpath", os.pathsep.join(jars), "-d", classes,
            source / "ReminderSchedule.java", source / "ScheduleResponse.java", source / "FileFireReceipts.java",
            source / "PlannerReminderController.java", source / "test/PlannerReminderControllerTest.java",
            source / "test/ReminderScheduleTest.java", source / "test/FileFireReceiptsTest.java",
        ], check=True)
        for test_class in ("ReminderScheduleTest", "FileFireReceiptsTest", "PlannerReminderControllerTest"):
            subprocess.run([
                str(java_bin / "java"), "-classpath", os.pathsep.join([classes, *jars]),
                f"dev.klaxon.v2.androiddevelopment.{test_class}",
            ], check=True)


if __name__ == "__main__":
    main()
