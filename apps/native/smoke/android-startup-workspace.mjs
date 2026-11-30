import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { withAndroidFixture } from "../../../spikes/p0/native/android-install.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { appId, packageAndroidDevelopment } from "../package-android-development.mjs";
import { dismissFirstBootDialog, focus, withEmulator } from "./android-emulator.mjs";
import { withForegroundPlanner, withPlannerRoute } from "./android-planner-fixture.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const link = (page, name) => page.getByRole("link", { name, exact: true });
const button = (page, name) => page.getByRole("button", { name, exact: true });

test("Android cold launch follows another client's startup choice and Settings restores Personal", { timeout: 900_000 }, async t => {
  const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klaxon-android-startup-workspace-"));
  try {
    assert.ok(process.argv.length <= 3, "Supply at most one standalone Development APK");
    const java = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
    assert.ok(process.argv[2] || java, "Supply a standalone Development APK or set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17");
    const apk = process.argv[2] ?? await packageAndroidDevelopment(root, undefined, sdk, java);
    await withLocalProvider(async ({ url, adminKey }) => {
      assert.equal(url, "http://127.0.0.1:3230");
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const credentials = { username: "android-startup-" + randomUUID(), password: randomBytes(24).toString("base64url") };
      const ownerId = await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
      const issuer = new ConvexHttpClient(url, { logger: false });
      const client = new ConvexHttpClient(url, { logger: false });
      const auth = await issuer.mutation("auth:signInWithUsernamePassword", credentials);
      assert.ok(auth.status === "complete" && auth.tokens.userId === ownerId);
      client.setAuth(auth.tokens.accessToken);
      let refreshToken = auth.tokens.refreshToken;
      async function refreshControl() {
        const result = await issuer.mutation("auth:refreshSession", { refreshToken });
        assert.ok(result.kind === "rotated" && result.tokens.userId === ownerId);
        refreshToken = result.tokens.refreshToken;
        client.setAuth(result.tokens.accessToken);
      }
      const personal = await client.mutation("workspaces:ensurePersonal", {});
      const { archive } = await client.query("backups:exportWorkspace", { workspaceId: personal._id });
      const copy = await client.mutation("backups:restoreWorkspace", { archive, operationId: randomUUID() });
      const personalTitle = "Personal Android startup task";
      const copyTitle = "Restored Android startup task";
      async function addTask(workspaceId, title) {
        await client.mutation("tasks:apply", { workspaceId, operationId: randomUUID(),
          command: { kind: "task.create", publicId: randomUUID(), title } });
      }
      await addTask(personal._id, personalTitle);
      await addTask(copy.workspaceId, copyTitle);
      const preference = workspaceId => client.query("workspaces:getStartupPreference", { workspaceId });
      const readStartup = () => client.mutation("workspaces:ensurePersonal", { openStartup: true });
      const sessions = async () => (await admin.function("public:listSessions", "auth", { userId: ownerId }))
        .map(row => row.sessionId).sort();
      await withEmulator(root, sdk, async adb => {
        await withPlannerRoute(adb, () => withAndroidFixture(adb, apk, appId, async () => {
          adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
          adb("shell", "wm", "dismiss-keyguard");
          adb("shell", "settings", "put", "system", "screen_off_timeout", "1800000");
          const pids = new Set();
          const sealed = () => {
            const [digest] = adb("shell", "run-as", appId, "sha256sum", "no_backup/localprovider-standalone.bin").split(/\s+/);
            assert.match(digest, /^[a-f0-9]{64}$/);
            return digest;
          };
          async function launch(action) {
            await withForegroundPlanner(adb, async page => {
              const pid = adb("shell", "pidof", appId);
              assert.match(pid, /^\d+$/);
              assert.ok(!pids.has(pid), "Expected a fresh Android process");
              pids.add(pid);
              page.setDefaultTimeout(25_000);
              dismissFirstBootDialog(adb, focus(adb));
              try {
                await action(page);
              } catch (error) {
                t.diagnostic(JSON.stringify({ launch: pids.size, window: focus(adb), route: page.url(),
                  alerts: await page.getByRole("alert").allTextContents().catch(() => []) }));
                throw error;
              }
            });
            adb("shell", "am", "force-stop", appId);
            assert.equal(adb("shell", "sh", "-c", "'pidof " + appId + " || true'"), "");
          }
          async function inbox(page, expectedTitle, absentTitle) {
            await link(page, "Tasks").click();
            await link(page, expectedTitle).waitFor();
            assert.equal(await link(page, absentTitle).count(), 0);
          }
          await launch(async page => {
            try {
              await page.getByLabel("Username", { exact: true }).fill(credentials.username);
              await page.getByLabel("Password", { exact: true }).fill(credentials.password);
            } catch {
              throw new Error("Could not enter synthetic Android credentials");
            }
            await button(page, "Sign in").click();
            await inbox(page, personalTitle, copyTitle);
          });
          const originalDigest = sealed();
          const issued = await sessions();
          assert.equal(issued.length, 2);
          async function checkSessions() {
            const resumed = await sessions();
            assert.ok(resumed.length === issued.length && resumed.every((id, index) => id === issued[index]),
              "Expected the original control client and Android sessions");
          }
          await refreshControl();
          const initial = await preference(copy.workspaceId);
          assert.equal(initial.isStartup, false);
          await client.mutation("workspaces:setStartupPreference", { workspaceId: copy.workspaceId,
            expectedRevision: initial.revision, operationId: randomUUID() });
          assert.equal((await readStartup()).publicId, copy.workspacePublicId);

          await launch(async page => {
            await inbox(page, copyTitle, personalTitle);
            await checkSessions();
            assert.notEqual(sealed(), originalDigest, "Android should rotate its protected session on cold resume");
            assert.equal(new URL(page.url()).searchParams.get("workspace"), copy.workspacePublicId);
            await page.getByText("Workspace ID " + copy.workspacePublicId, { exact: true }).waitFor();
            await link(page, "Return to personal workspace").click();
            await link(page, personalTitle).waitFor();
            const settings = link(page, "Settings");
            if (!await settings.isVisible()) await page.getByRole("button", { name: "More", exact: true }).click();
            await settings.click();
            await button(page, "Manage startup workspace").click();
            await button(page, "Use Personal at startup").click();
            await page.getByText("This workspace opens at startup.", { exact: true }).waitFor();
          });
          const resetDigest = sealed();
          await refreshControl();
          assert.equal((await readStartup()).publicId, personal.publicId);
          await launch(async page => {
            await inbox(page, personalTitle, copyTitle);
            assert.notEqual(sealed(), resetDigest);
            await checkSessions();
            assert.equal(new URL(page.url()).searchParams.has("workspace"), false);
            if (!await button(page, "Sign out").isVisible()) await button(page, "More").click();
            await button(page, "Sign out").click();
            await button(page, "Sign in").waitFor();
          });
          assert.equal(pids.size, 3);
          t.diagnostic("Three Android processes confirmed the original protected session, the saved restored workspace ID and the Personal reset.");
          adb("shell", "run-as", appId, "test", "!", "-f", "no_backup/localprovider-standalone.bin");
        }));
        assert.equal(adb("shell", "pm", "list", "packages", appId), "");
      });
      await issuer.mutation("auth:signOut", { refreshToken });
      assert.equal((await sessions()).length, 0);
    });
  } finally {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^klaxon-android-startup-workspace-[a-z0-9]+$/i);
    await rm(root, { recursive: true, maxRetries: 12, retryDelay: 250 });
  }
});
