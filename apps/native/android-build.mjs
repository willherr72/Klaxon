import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const toolRoot = fileURLToPath(new URL("../../", import.meta.url));
const p0 = "spikes/p0/native";
// Releases are built on Windows. Linux and macOS can build the same package for local testing.
const windows = process.platform === "win32";

export async function prepareAndroidBuild(root, sourceRoot, sdk, java, androidHome, variables) {
  const native = join(root, "apps/native");
  const rust = join(native, "src-tauri");
  const npm = join(dirname(process.execPath), windows ? "node_modules/npm/bin/npm-cli.js" : "../lib/node_modules/npm/bin/npm-cli.js");
  const home = process.env.USERPROFILE ?? homedir();
  const env = {
    ...Object.fromEntries(["APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)",
      "SystemRoot", "SystemDrive", "UserProfile", "USERNAME", "TEMP", "TMP", "ComSpec", "PATHEXT",
      "CARGO_HOME", "RUSTUP_HOME", "GRADLE_USER_HOME", "HOME", "USER", "LANG", "TMPDIR"]
      .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])),
    USERPROFILE: home,
    PATH: join(home, ".cargo/bin") + delimiter + process.env.PATH,
    JAVA_HOME: java, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk,
    NDK_HOME: join(sdk, "ndk/27.1.12297006"),
    ANDROID_USER_HOME: androidHome,
    CARGO_NET_OFFLINE: "true", npm_config_offline: "true",
    ...variables,
  };
  function run(cwd, ...args) {
    const result = spawnSync(process.execPath, args, { cwd, env, stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, "Android packaging command failed");
  }
  for (const path of ["apps/native/package.json", "apps/native/src-tauri", "apps/native/legacy-import", p0 + "/src-tauri/src"]) {
    await cp(join(sourceRoot, path), join(root, path), {
      recursive: true,
      filter: source => !/[\\/](?:target|gen|\.git)(?:[\\/]|$)/.test(source),
    });
  }
  await symlink(join(toolRoot, "apps/native/node_modules"), join(native, "node_modules"), "junction");
  const tauri = (...args) => run(native, npm, "run", "tauri", "--", ...args);
  return { native, rust, run, tauri, env };
}

export async function initAndroidProject(rust, tauri, env, { allowGradleDownloads = false } = {}) {
  tauri("android", "init", "--ci", "--skip-targets-install");
  const gradle = join(rust, "gen/android");
  // `android init` writes Tauri's placeholder launcher icon; install the Klaxon Planner icon.
  await cp(fileURLToPath(new URL("./android-launcher/res", import.meta.url)), join(gradle, "app/src/main/res"),
    { recursive: true, force: true });
  const wrapper = join(gradle, windows ? "gradlew.bat" : "gradlew");
  const script = await readFile(wrapper, "utf8");
  // The batch wrapper passes its arguments as %*; the shell wrapper ends by running Java with "$@".
  const forward = windows ? "GradleWrapperMain %*" : 'exec "$JAVACMD" "$@"';
  assert.equal(script.split(forward).length, 2, "Expected one place where the Gradle wrapper forwards its arguments");
  const wrapperProperties = await readFile(join(gradle, "gradle/wrapper/gradle-wrapper.properties"), "utf8");
  const distribution = /distributionUrl=.*\/(gradle-[\d.]+-bin)\.zip/.exec(wrapperProperties)?.[1];
  assert.ok(distribution);
  if (!allowGradleDownloads) {
    const cached = await readdir(
      join(env.GRADLE_USER_HOME ?? join(env.USERPROFILE, ".gradle"), "wrapper/dists", distribution),
      { recursive: true },
    );
    const launcher = join(distribution.replace(/-bin$/, ""), "bin", windows ? "gradle.bat" : "gradle");
    assert.ok(cached.some(path => path.endsWith(launcher)), "The Gradle distribution must already be cached");
  }
  await writeFile(join(gradle, "fixture.init.gradle"), `
gradle.beforeProject { project ->
    if (project.path == ':tauri-android') {
        project.layout.buildDirectory.set(project.rootProject.layout.buildDirectory.dir('tauri-android'))
    }
}
`);
  const offline = allowGradleDownloads ? "" : " --offline";
  await writeFile(wrapper, script.replace(forward, forward + offline
    + " --no-daemon -Pkotlin.compiler.execution.strategy=in-process --init-script "
    + (windows ? '"%~dp0fixture.init.gradle"' : '"$APP_HOME/fixture.init.gradle"')));
  return gradle;
}

export function plannerIntentFilters(xml, scheme, shareActivity) {
  assert.match(xml, /android:launchMode="singleTask"/);
  assert.equal(xml.split("</activity>").length, 2);
  return xml.replace("</activity>", `
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="${scheme}" android:host="task" android:pathPrefix="/" />
            </intent-filter>${shareActivity ? `
        </activity>
        <activity android:name=".ShareActivity" android:exported="true"
            android:theme="@android:style/Theme.NoDisplay" android:taskAffinity=""
            android:excludeFromRecents="true">` : ""}
            <intent-filter>
                <action android:name="android.intent.action.SEND" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="text/plain" />
            </intent-filter>
        </activity>`);
}
