"""Exercise the release lint task ordering with a cached Gradle installation."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


def rehearse(gradle):
    hook = Path(__file__).resolve().parents[1] / "planner-release-source-lint.gradle"
    report = '<issues format="6" by="lint synthetic"/>'
    with tempfile.TemporaryDirectory(prefix="klaxon-gradle-lint-") as folder:
        root = Path(folder)
        gradle_home = root / "gradle-home"
        init_script = root / "fixture.init.gradle"
        shutil.copyfile(hook, init_script)
        (root / "settings.gradle").write_text("rootProject.name='fixture'\ninclude ':app'\n")
        app = root / "app"
        app.mkdir()
        (app / "build.gradle").write_text("""
tasks.register('assembleArm64Release')
tasks.register('lintArm64Release') {
    doLast {
        if (project.hasProperty('skipFixtureReport')) return
        def file = layout.buildDirectory.file('reports/lint-results-arm64Release.xml').get().asFile
        file.parentFile.mkdirs()
        file.text = '%s'
    }
}
""" % report)
        args = [str(gradle), "--offline", "--no-daemon", "--init-script", str(init_script), ":app:assembleArm64Release"]
        env = {**os.environ, "GRADLE_USER_HOME": str(gradle_home)}
        first = subprocess.run(args, cwd=root, env=env, capture_output=True, text=True)
        if first.returncode:
            raise RuntimeError(first.stdout + first.stderr)
        retained = root / "android-release-lint.xml"
        assert retained.read_text() == report, "Expected the exact XML emitted by the lint task"
        retained.unlink()
        (app / "build/reports/lint-results-arm64Release.xml").unlink()
        second = subprocess.run([*args, "-PskipFixtureReport"], cwd=root, env=env, capture_output=True, text=True)
        assert second.returncode and not retained.exists(), "Missing lint output should fail the build"
    print("Gradle retained the full lint task's exact XML and rejected an assembly missing that report.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gradle", type=Path, required=True)
    rehearse(parser.parse_args().gradle.resolve(strict=True))
