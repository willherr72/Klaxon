import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { observePlannerCommands, withPlannerInstall, withPlannerRoute } from "./android-planner-fixture.mjs";
import { withAndroidActivity } from "../../../spikes/p0/native/smoke.mjs";
import { focus, serial, withEmulator } from "./android-emulator.mjs";
import { appId, packageAndroidDevelopment } from "../package-android-development.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");

async function measureIntentReads(page, adb, openTask) {
  const probe = await observePlannerCommands(page, ["take_android_share", "take_android_task_link"]);
  try {
    await openTask();
    const active = await probe.read();
    assert.ok(active.take_android_share > 0 && active.take_android_task_link > 0,
      "The warm Android task intent must reach both observed command reads");
    const foreground = async () => {
      assert.equal(await page.evaluate(() => document.visibilityState), "visible");
      assert.ok(focus(adb).includes(appId + "/"), "Expected the foreground planner Activity");
    };
    await foreground();
    const start = performance.now();
    await delay(5000);
    const end = await probe.read();
    const idleMs = Math.round(performance.now() - start);
    await foreground();
    assert.deepEqual(end, active, "A quiet, visible planner must leave both Android intent slots idle");
    console.log("Packaged Android intent reads", { warmTask: active, idleMs,
      idle: { take_android_share: end.take_android_share - active.take_android_share,
        take_android_task_link: end.take_android_task_link - active.take_android_task_link } });
  } finally {
    await probe.close();
  }
}

test("Android Development reviews shared text, opens task links, resumes edits, and stays signed out across fresh processes", { timeout: 900_000 }, async () => {
  const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
  const java = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
  assert.ok(java, "Set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17");
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klaxon-p6-android-"));
  try {
    await withLocalProvider(async ({ url, adminKey }) => {
      assert.equal(url, "http://127.0.0.1:3230");
      // P0 uses an origin-qualified record for issuers other than its port 3210 fixture.
      const slot = "no_backup/localprovider-hosted-" + createHash("sha256").update(url).digest("hex") + ".bin";
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const username = "p6-android-" + randomUUID();
      const password = randomBytes(24).toString("base64url");
      const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password })
        .catch(() => { throw new Error("Synthetic enrollment failed"); });
      const apk = await packageAndroidDevelopment(root, owner, sdk, java);
      await withEmulator(root, sdk, async (adb, bytes) => {
        await withPlannerRoute(adb, async () => {
          await withPlannerInstall(adb, bytes, apk, { username, password, owner }, async () => {
            const title = "Synthetic Android planner task";
            const edited = title + " revised";
            const digest = () => {
              const [value] = adb("shell", "run-as", appId, "sha256sum", slot).split(/\s+/);
              assert.match(value, /^[a-f0-9]{64}$/);
              return value;
            };
            const pids = new Set();
            const share = (text, ...extra) => [
              "-a", "android.intent.action.SEND", "-t", "text/plain",
              "--es", "android.intent.extra.TEXT", text, ...extra, "-p", appId,
            ];
            const view = uri => ["-a", "android.intent.action.VIEW", "-c", "android.intent.category.BROWSABLE", "-d", uri];
            let taskUri;
            const deliver = (...args) => adb("shell", "am", "start", "-W", "--user", "0", ...args);
            async function launch(action, launchArgs) {
              adb("shell", "am", "force-stop", appId);
              assert.equal(adb("shell", "sh", "-c", "'pidof " + appId + " || true'"), "");
              await withAndroidActivity(adb, serial, appId, async (page, pid) => {
                assert.ok(!pids.has(pid));
                pids.add(pid);
                page.setDefaultTimeout(20_000);
                await action(page);
              }, { primaryUser: true, launchArgs, routedPlanner: true });
            }
            await launch(async page => {
              await page.getByRole("button", { name: "Sign in", exact: true }).click();
              await page.getByRole("link", { name: "Tasks", exact: true }).click();
              await page.getByLabel("New task title").fill(title);
              await page.getByRole("button", { name: "Add task", exact: true }).click();
              await page.getByRole("button", { name: "Edit " + title, exact: true }).click();
              await page.getByLabel("Task title", { exact: true }).fill(edited);
              await page.getByRole("button", { name: "Save", exact: true }).click();
              await page.getByRole("link", { name: edited, exact: true }).waitFor();
            });
            assert.ok(!adb("shell", "run-as", appId, "ls", "-1", "cache").includes("p0-local-input.json"));
            const before = digest();
            const sessionCount = async () =>
              (await admin.function("public:listSessions", "auth", { userId: owner })).length;
            await launch(async page => {
              await page.getByRole("link", { name: "Tasks", exact: true }).click();
              await page.getByRole("link", { name: edited, exact: true }).waitFor();
              assert.notEqual(digest(), before, "Expected a rotated protected session after process restart");
              assert.equal(await sessionCount(), 1);
              await page.getByRole("link", { name: edited, exact: true }).click();
              await page.getByText("Android task link", { exact: true }).click();
              taskUri = await page.getByRole("textbox", { name: "Android task link" }).inputValue();
              assert.match(taskUri, /^klaxon-dev:\/\/task\/[a-f0-9-]+\/[a-f0-9-]+$/);
              await page.getByRole("button", { name: "Close task", exact: true }).click();
              const resolve = uri => adb("shell", "cmd", "package", "resolve-activity", "--brief", ...view(uri));
              assert.ok(resolve(taskUri).includes(appId + "/.MainActivity"));
              assert.ok(!resolve(taskUri.replace("klaxon-dev:", "klaxon:")).includes(appId));
              assert.ok(!resolve(taskUri.replace("://task/", "://other/")).includes(appId));
              deliver(...view(taskUri.replace(/[^/]+(?=\/[^/]+$)/, "other-workspace")));
              await delay(1250);
              assert.equal(new URL(page.url()).hash, "#/inbox");
              deliver(...view(taskUri + "/extra"));
              await delay(1250);
              assert.equal(new URL(page.url()).hash, "#/inbox");
              deliver(...view(taskUri.replace(/[^/]+$/, "missing-task")));
              await page.getByText("This task is no longer available.", { exact: true }).waitFor();
              await page.getByRole("button", { name: "Close task", exact: true }).click();
              await page.getByLabel("New task title").fill("Synthetic unsaved draft");
              deliver(...view(taskUri));
              await page.getByRole("alert").filter({ hasText: "Save or discard your draft" }).waitFor();
              assert.equal(await page.getByLabel("New task title").inputValue(), "Synthetic unsaved draft");
              await page.getByLabel("New task title").fill("");
              await measureIntentReads(page, adb, async () => {
                deliver(...view(taskUri));
                await page.getByRole("heading", { name: "Task details", exact: true }).waitFor();
              });
              await page.getByRole("button", { name: "Close task", exact: true }).click();
              await delay(1250);
              assert.equal(new URL(page.url()).hash, "#/inbox");
              const first = "Synthetic-warm-shared-text";
              deliver(...share(first));
              const body = page.getByLabel("Capture text", { exact: true });
              await page.waitForFunction(text => document.querySelector("textarea[data-quick-capture]")?.value === text, first);
              assert.equal(new URL(page.url()).hash, "#/capture");
              deliver(...share("Synthetic-blocked-share"));
              await page.getByRole("status").filter({ hasText: "Shared text was discarded" }).waitFor();
              assert.equal(await body.inputValue(), first);
              await page.getByRole("button", { name: "Discard capture draft", exact: true }).click();
              await page.waitForFunction(() => document.querySelector("textarea[data-quick-capture]")?.value === "");
              await page.getByRole("link", { name: "Tasks", exact: true }).click();
              deliver(...share(first));
              await page.waitForFunction(text => document.querySelector("textarea[data-quick-capture]")?.value === text, first);
              await body.fill(first + "-reviewed");
              await page.getByRole("button", { name: "Save capture", exact: true }).click();
              await page.getByText("Capture saved.", { exact: true }).waitFor();
              await page.getByRole("link", { name: "Tasks", exact: true }).click();
              deliver(...share("Synthetic-file-share", "--eu", "android.intent.extra.STREAM", "content://synthetic/file"));
              await delay(1250);
              assert.equal(new URL(page.url()).hash, "#/inbox");
            });
            await launch(async page => {
              await page.getByRole("heading", { name: "Task details", exact: true }).waitFor();
              await page.getByText("Android task link", { exact: true }).waitFor();
              await page.getByRole("button", { name: "Close task", exact: true }).click();
              await delay(1250);
              assert.ok(!new URL(page.url()).hash.startsWith("#/tasks/"));
            }, view(taskUri));
            await launch(async page => {
              const body = page.getByLabel("Capture text", { exact: true });
              await page.waitForFunction(() => location.hash === "#/capture" &&
                document.querySelector("textarea[data-quick-capture]")?.value === "Synthetic-cold-shared-text");
              assert.equal(await body.inputValue(), "Synthetic-cold-shared-text");
              await body.fill("Synthetic-cold-shared-text-reviewed");
              await page.getByRole("button", { name: "Save capture", exact: true }).click();
              await page.getByText("Capture saved.", { exact: true }).waitFor();
              if (!await page.getByRole("button", { name: "Sign out", exact: true }).isVisible()) await page.getByRole("button", { name: "More", exact: true }).click();
              await page.getByRole("button", { name: "Sign out", exact: true }).click();
              await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
            }, share("Synthetic-cold-shared-text"));
            assert.equal(await sessionCount(), 0);
            adb("shell", "run-as", appId, "test", "!", "-e", slot);
            await launch(async page => {
              await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
              assert.equal(await page.getByRole("link", { name: "Tasks", exact: true }).count(), 0);
            }, view(taskUri));
            assert.equal(await sessionCount(), 0);
            assert.equal(pids.size, 5);
          });
          assert.equal(adb("shell", "pm", "list", "packages", appId), "");
          const control = new ConvexHttpClient(url, { logger: false });
          const signIn = await control.mutation("auth:signInWithUsernamePassword", { username, password });
          assert.ok(signIn.status === "complete" && signIn.tokens.userId === owner,
            "Expected a separate authenticated control session");
          control.setAuth(signIn.tokens.accessToken);
          const paginationOpts = { cursor: null, numItems: 10 };
          try {
            const workspaces = await control.query("workspaces:list", { paginationOpts });
            assert.equal(workspaces.page.length, 1);
            const rows = await control.query("tasks:list", {
              workspaceId: workspaces.page[0]._id, filter: { kind: "status", status: "inbox" }, paginationOpts,
            });
            assert.deepEqual(rows.page.map(task => task.title), ["Synthetic Android planner task revised"]);
            const captures = await control.query("captures:list", {
              workspaceId: workspaces.page[0]._id, paginationOpts,
            });
            assert.deepEqual(captures.page.map(capture => capture.body).sort(),
              ["Synthetic-cold-shared-text-reviewed", "Synthetic-warm-shared-text-reviewed"]);
          } finally {
            await control.mutation("auth:signOut", { refreshToken: signIn.tokens.refreshToken });
          }
        });
      });
    });
  } finally {
    const resolved = await realpath(root);
    assert.equal(dirname(resolved), temp);
    assert.match(basename(resolved), /^klaxon-p6-android-[a-z0-9]+$/i);
    await rm(resolved, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
  }
});
