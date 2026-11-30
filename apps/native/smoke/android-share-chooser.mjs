import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { buildSender, selectPlanner, sender } from "./android-share-sender.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { appId, packageAndroidDevelopment } from "../package-android-development.mjs";
import { dismissFirstBootDialog, withEmulator } from "./android-emulator.mjs";
import { withForegroundPlanner, withPlannerInstall, withPlannerRoute } from "./android-planner-fixture.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../backend/package.json", import.meta.url))("convex/browser");
test("Android system Sharesheet opens editable Capture and writes only the explicitly saved edit", { timeout: 1_200_000 }, async () => {
  const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
  const jdk = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
  assert.ok(jdk, "Set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17");
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "p6sh-"));
  try {
    await withLocalProvider(async ({ url, adminKey }) => {
      assert.equal(url, "http://127.0.0.1:3230");
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const account = { username: "p6-share-" + randomUUID(), password: randomBytes(24).toString("base64url") };
      const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, account);
      const captures = async () => {
        const result = await admin.query("_system/cli/tableData", {
          table: "captures", order: "asc", paginationOpts: { numItems: 10, cursor: null },
        });
        assert.equal(result.isDone, true);
        return result.page.map(({ body, revision }) => ({ body, revision }));
      };
      const edited = "Synthetic chooser capture, edited before saving.";
      const saved = [{ body: edited, revision: 1 }];
      await withEmulator(root, sdk, async (adb, bytes) => {
        const apk = await packageAndroidDevelopment(root, owner, sdk, jdk);
        const badging = execFileSync(join(sdk, "build-tools/36.0.0/aapt.exe"), ["dump", "badging", apk], { encoding: "utf8", windowsHide: true });
        const label = /^application-label:'([^']+)'/m.exec(badging)?.[1];
        assert.ok(label, "Expected the packaged planner's Android label");
        const senderApk = await buildSender(root, sdk, jdk);
        assert.equal(adb("shell", "pm", "list", "packages", sender), "");
        assert.match(adb("install", "-t", senderApk), /Success/);
        try {
          await withPlannerRoute(adb, () => withPlannerInstall(adb, bytes, apk, { ...account, owner }, async () => {
            adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
            adb("shell", "wm", "dismiss-keyguard");
            adb("shell", "settings", "put", "system", "screen_off_timeout", "1800000");
            dismissFirstBootDialog(adb);
            await withForegroundPlanner(adb, async page => {
              page.setDefaultTimeout(30_000);
              await page.getByRole("button", { name: "Sign in", exact: true }).click();
              const inbox = page.getByRole("link", { name: "Tasks", exact: true }).first();
              await inbox.click();
              const body = page.getByRole("textbox", { name: "Capture text", exact: true });
              async function review(text) {
                await selectPlanner(adb, text, label, appId);
                await page.waitForFunction(text => location.hash === "#/capture" &&
                  document.querySelector("textarea[data-quick-capture]")?.value === text, text);
                assert.equal(await body.isEditable(), true);
                assert.deepEqual(await captures(), []);
              }
              await review("Synthetic-chooser-discard");
              await body.fill("Synthetic discarded edit");
              await page.getByRole("button", { name: "Discard capture draft", exact: true }).click();
              assert.equal(await body.inputValue(), "");
              assert.deepEqual(await captures(), []);
              console.log("Discard cleared the edited draft. Convex captures: 0.");
              await inbox.click();
              await review("Synthetic-chooser-save");
              await body.fill(edited);
              assert.deepEqual(await captures(), []);
              await page.getByRole("button", { name: "Save capture", exact: true }).click();
              await page.getByText("Capture saved.", { exact: true }).waitFor();
              assert.deepEqual(await captures(), saved);
            });
          }));
        } finally {
          assert.equal(adb("uninstall", sender), "Success");
          assert.equal(adb("shell", "pm", "list", "packages", sender), "");
        }
      });
      assert.deepEqual(await captures(), saved);
      console.log("After APK and emulator teardown, Convex captures:", JSON.stringify(saved));
    });
  } finally {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^p6sh-[a-z0-9]+$/i);
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
  }
});
