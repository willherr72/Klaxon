import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { withAndroidActivity } from "../../../spikes/p0/native/smoke.mjs";
import { appId, packageAndroidDevelopment } from "../package-android-development.mjs";
import { serial, withEmulator } from "./android-emulator.mjs";
import { withPlannerInstall, withPlannerRoute } from "./android-planner-fixture.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const title = "Synthetic pre-upgrade task";
const edited = "Synthetic post-upgrade edit";
const sha256 = data => createHash("sha256").update(data).digest("hex");

async function extractBaseline(root, commit) {
  assert.match(commit ?? "", /^[0-9a-f]{40}$/, "Set KLAXON_ANDROID_BASELINE_COMMIT to a full local commit ID");
  const source = join(root, "baseline-source");
  await mkdir(source);
  const archive = join(root, "source.tar");
  execFileSync("git", ["archive", "--output", archive, commit, "apps/web", "apps/native", "spikes/p0/native"],
    { cwd: repo, windowsHide: true });
  execFileSync("tar.exe", ["-xf", archive, "-C", source], { windowsHide: true });
  for (const app of ["web", "native"]) {
    const lock = "apps/" + app + "/package-lock.json";
    const readLock = async root => (await readFile(join(root, lock), "utf8")).replaceAll("\r\n", "\n");
    assert.ok(await readLock(repo) === await readLock(source), "Historical build requires matching cached dependencies");
  }
  await symlink(join(repo, "apps/web/node_modules"), join(source, "apps/web/node_modules"), "junction");
  return source;
}

function installed(adb, code) {
  const packages = adb("shell", "pm", "list", "packages", "--user", "0", "--show-versioncode", "-U", appId);
  assert.ok(packages.startsWith("package:" + appId + " "));
  assert.equal(Number(/\bversionCode:(\d+)\b/.exec(packages)?.[1]), code);
  const uid = /\buid:(\d+)\b/.exec(packages)?.[1];
  assert.ok(uid);
  return uid;
}

async function readTask(url, { owner, username, password }, taskId) {
  const client = new ConvexHttpClient(url, { logger: false });
  const login = await client.mutation("auth:signInWithUsernamePassword", { username, password });
  assert.ok(login.status === "complete" && login.tokens.userId === owner);
  client.setAuth(login.tokens.accessToken);
  try {
    const workspaces = await client.query("workspaces:list", { paginationOpts: { cursor: null, numItems: 2 } });
    assert.equal(workspaces.page.length, 1);
    const workspaceId = workspaces.page[0]._id;
    const row = await client.query("tasks:get", { workspaceId, publicId: taskId });
    assert.equal(row?.publicId, taskId);
    return { workspaceId, rowId: row._id, title: row.title, revision: row.revision };
  } finally {
    await client.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
  }
}

test("Android Development retains the session and edited task after upgrade and a refused downgrade",
  { timeout: 1_800_000 }, async t => {
    const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
    const java = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
    assert.ok(java, "Set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17");
    const temp = await realpath(tmpdir());
    const root = await mkdtemp(join(temp, "klaxon-upgrade-"));
    try {
      const commit = process.env.KLAXON_ANDROID_BASELINE_COMMIT;
      const sourceRoot = await extractBaseline(root, commit);
      const androidHome = join(root, "signing");
      await mkdir(androidHome);
      const keytool = join(java, "bin/keytool.exe");
      const key = ["-keystore", join(androidHome, "debug.keystore"), "-alias", "androiddebugkey", "-storepass", "android"];
      execFileSync(keytool, ["-genkeypair", ...key, "-keypass", "android", "-keyalg", "RSA", "-validity", "30",
        "-dname", "CN=Klaxon disposable Android upgrade"], { windowsHide: true, stdio: "pipe" });
      const signer = sha256(execFileSync(keytool, ["-exportcert", ...key], { windowsHide: true }));
      await withLocalProvider(async ({ url, adminKey }) => {
        assert.equal(url, "http://127.0.0.1:3230");
        const admin = new ConvexHttpClient(url, { logger: false });
        admin.setAdminAuth(adminKey);
        const username = "upgrade-" + randomUUID();
        const password = randomBytes(24).toString("base64url");
        const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password });
        const account = { username, password, owner };
        const sessions = () => admin.function("public:listSessions", "auth", { userId: owner });
        const baseline = await packageAndroidDevelopment(join(root, "before"), owner, sdk, java,
          { sourceRoot, androidHome, versionCode: 6001 });
        const target = await packageAndroidDevelopment(join(root, "after"), owner, sdk, java,
          { androidHome, versionCode: 6002 });
        for (const [label, apk] of [[commit, baseline], ["working tree", target]]) {
          const verified = execFileSync(join(java, "bin/java.exe"), ["-jar", join(sdk, "build-tools/36.0.0/lib/apksigner.jar"),
            "verify", "--print-certs", apk], { windowsHide: true, encoding: "utf8" });
          assert.deepEqual([...verified.matchAll(/^Signer #\d+ certificate SHA-256 digest: (\w+)\s*$/gm)]
            .map(match => match[1]), [signer]);
          t.diagnostic(label + " APK SHA-256 " + sha256(await readFile(apk)));
        }
        await withEmulator(root, sdk, (adb, bytes) => withPlannerRoute(adb, () =>
          withPlannerInstall(adb, bytes, baseline, account, async () => {
            const uid = installed(adb, 6001);
            const launch = action => withAndroidActivity(adb, serial, appId, action, { primaryUser: true, routedPlanner: true });
            const taskId = await launch(async page => {
              await page.getByRole("button", { name: "Sign in", exact: true }).click({ timeout: 60_000 });
              await page.getByRole("link", { name: "Inbox", exact: true }).click();
              await page.getByLabel("New task title").fill(title);
              await page.getByRole("button", { name: "Add task", exact: true }).click();
              const id = await page.getByRole("link", { name: title, exact: true }).getAttribute("data-task-link");
              assert.match(id, /^[0-9a-f-]{36}$/);
              return id;
            });
            const before = await readTask(url, account, taskId);
            assert.equal(before.title, title);
            assert.equal(before.revision, 1);
            const original = await sessions();
            assert.equal(original.length, 1);
            const slot = "no_backup/localprovider-hosted-" + sha256(url) + ".bin";
            const digest = () => adb("shell", "run-as", appId, "sha256sum", slot).split(/\s+/)[0];
            adb("shell", "am", "force-stop", appId);
            adb("shell", "run-as", appId, "test", "!", "-e", "cache/p0-local-input.json");
            const saved = digest();
            assert.match(saved, /^[a-f0-9]{64}$/);
            assert.match(adb("install", "-r", target), /(?:^|\n)Success$/);
            assert.equal(installed(adb, 6002), uid);
            assert.equal(digest(), saved);
            await launch(async page => {
              await page.getByRole("link", { name: "Inbox", exact: true }).click({ timeout: 60_000 });
              const link = page.getByRole("link", { name: title, exact: true });
              assert.equal(await link.getAttribute("data-task-link"), taskId);
              await link.click();
              await page.waitForURL("**/#/tasks/" + taskId);
              const editor = page.getByRole("textbox", { name: "Title", exact: true });
              assert.equal(await editor.inputValue(), title);
              await editor.fill(edited);
              await page.getByRole("button", { name: "Save task", exact: true }).click();
              await page.getByRole("status").filter({ hasText: "Task saved." }).waitFor();
            });
            const resumed = await sessions();
            assert.equal(resumed.length, 1);
            assert.ok(resumed[0].sessionId === original[0].sessionId);
            assert.ok(resumed[0].lastRefreshedAt > original[0].lastRefreshedAt);
            adb("shell", "am", "force-stop", appId);
            const refreshed = digest();
            assert.match(refreshed, /^[a-f0-9]{64}$/);
            assert.notEqual(refreshed, saved);

            assert.throws(() => adb("install", "-r", baseline), error =>
              error.status === 1 && /\bFailure \[INSTALL_FAILED_VERSION_DOWNGRADE[:\]]/.test(
                String(error.stdout) + "\n" + String(error.stderr)));
            assert.equal(installed(adb, 6002), uid);
            assert.equal(digest(), refreshed);
            await launch(async page => {
              await page.getByRole("link", { name: "Inbox", exact: true }).click({ timeout: 60_000 });
              const link = page.getByRole("link", { name: edited, exact: true });
              assert.equal(await link.getAttribute("data-task-link"), taskId);
              await link.click();
              await page.waitForURL("**/#/tasks/" + taskId);
              assert.equal(await page.getByRole("textbox", { name: "Title", exact: true }).inputValue(), edited);
            });
            const recovered = await sessions();
            assert.equal(recovered.length, 1);
            assert.equal(recovered[0].sessionId, original[0].sessionId);
            assert.ok(recovered[0].lastRefreshedAt > resumed[0].lastRefreshedAt);
            const after = await readTask(url, account, taskId);
            assert.deepEqual(after, { ...before, title: edited, revision: before.revision + 1 });
            t.diagnostic(appId + " uid " + uid + " versionCode 6001 -> 6002; signer SHA-256 " + signer);
            t.diagnostic("Task " + taskId + " row " + before.rowId + " revision 1 -> 2");
            t.diagnostic("Normal adb install -r of 6001 returned INSTALL_FAILED_VERSION_DOWNGRADE. Version 6002 resumed the original session.");
          })));
      });
    } finally {
      const path = await realpath(root);
      assert.equal(dirname(path), temp);
      assert.match(basename(path), /^klaxon-upgrade-[a-z0-9]+$/i);
      await rm(path, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
    }
  });
