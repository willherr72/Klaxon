import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withPushOwner } from "../../backend/test/push-owner-fixture.mjs";
import { withLoopbackRelay } from "../../../spikes/p0/native/local-provider/relay.mjs";
import { appId, packageAndroidDevelopment } from "../package-android-development.mjs";
import { withEmulator } from "./android-emulator.mjs";
import { providePlannerSignIn, withForegroundPlanner, withPlannerInstall, withPlannerRoute } from "./android-planner-fixture.mjs";
import { packageDriver } from "./android-receipts.mjs";
import { checkGuestReboot } from "./android-planner-guest-reboot.mjs";

const ledger = "no_backup/native-reminder-fire-receipts-v1";
const driver = "PairInstrumentation";
const driverId = appId + ".pairtest";
const digest = bytes => createHash("sha256").update(bytes).digest();
function expectedLedger(scopeFields, ...occurrences) {
  const keys = occurrences.map(occurrence => digest(Buffer.concat([...scopeFields, occurrence].flatMap(id => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(id.length);
    return [length, Buffer.from(id, "utf16le").swap16()];
  }))));
  return Buffer.concat([digest(Buffer.concat([Buffer.from("klaxon.dev/fire-receipts/v1"), ...keys])), ...keys]);
}

async function until(check, label, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await delay(400); }
  assert.fail(label);
}

function tapSystemControl(adb, pattern) {
  const hierarchy = "/data/local/tmp/klaxon-planner-system.xml";
  try {
    const result = adb("shell", "uiautomator", "dump", hierarchy);
    // A changing window can return "null root node" with exit status zero and no XML.
    if (!result.includes(hierarchy)) return false;
    const xml = adb("shell", "sh", "-c", "'if [ -s " + hierarchy + " ]; then cat " + hierarchy + "; fi'");
    const node = [...xml.matchAll(/<node\b[^>]*>/g)].map(match => match[0]).find(node => pattern.test(node));
    const bounds = node && /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
    if (!bounds) return false;
    const [x, y, right, bottom] = bounds.slice(1).map(Number);
    adb("shell", "input", "tap", String((x + right) >> 1), String((y + bottom) >> 1));
    return true;
  } finally {
    adb("shell", "rm", "-f", hierarchy);
  }
}

// Run the reboot scenario directly with node android-planner-reminders.mjs --guest-reboot.
const reboot = process.argv.includes("--guest-reboot");
const idle = process.argv.includes("--idle-traffic");
test(idle ? "paired foreground planner idle traffic across protected session rotation"
  : reboot ? "paired foreground planner survives a guest reboot and requires fresh opt-in"
  : "foreground planner drops armed reminders on disconnect, Android permission loss and owner withdrawal", { timeout: 1200000 }, async () => {
  const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
  const java = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
  assert.ok(java, "Set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17");
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "p6plan-"));
  try {
    await withPushOwner(async ({ url, credentials, userId, scope, device, change, request, mutate, admin, client, configure, refresh }) => {
      assert.equal(url, "http://127.0.0.1:3230");
      // Let first-boot system services settle while the offline APK builds.
      await withEmulator(root, sdk, async (adb, bytes) => {
        const target = await packageAndroidDevelopment(root, userId, sdk, java);
        const [apk, instrumentation] = await packageDriver(root, sdk, java, target, driver, driverId);
        await refresh();
        await mutate("delivery:setEnabled", { ...scope, ...change(0), enabled: true });
        const web = await mutate("delivery:register", request);
        await configure({ ENABLED: "false" }); // No delivery provider is enabled while any reminder exists.
        const ownerGrant = await mutate("nativeReminders:setEnabled", { ...scope, ...change(0), enabled: true });
        const binding = { ...device, userId, subscriptionPublicId: web.targetPublicId, grantRevision: ownerGrant.revision };
        const paired = { ...binding, deviceRevision: 1 };
        async function targetFor(dueAt) {
          await refresh();
          const saved = await mutate("reminders:create", { ...scope, operationId: randomUUID(),
            reminder: { title: "Synthetic Android assignment", timezone: "UTC", dueAt } });
          const reminder = await client.query("reminders:get", { ...scope, publicId: saved.targetPublicId });
          return { ...paired, reminderPublicId: reminder.publicId, reminderRevision: reminder.revision,
            occurrencePublicId: reminder.occurrence.publicId };
        }
        async function assign(dueAt) {
          const assigned = await targetFor(dueAt);
          assert.equal(await admin.function("nativeReminders:assign", undefined, assigned), true);
          return assigned.occurrencePublicId;
        }
        async function history() {
          await refresh();
          return (await client.query("delivery:history", { ...scope, paginationOpts: { numItems: 20, cursor: null } })).page;
        }
        const traffic = idle && (await import("./android-planner-traffic.mjs")).plannerTraffic();
        await withLoopbackRelay(3230, relay => withPlannerRoute(adb, route =>
          withPlannerInstall(adb, bytes, apk, { ...credentials, owner: userId }, async () => {
            // CDP can drive a WebView behind the lock screen. Native consent requires the visible Activity.
            adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
            adb("shell", "wm", "dismiss-keyguard");
            adb("shell", "settings", "put", "system", "screen_off_timeout", "1800000");
            const focus = () => adb("shell", "dumpsys", "window").split(/\r?\n/)
              .find(line => line.includes("mCurrentFocus="))?.trim() ?? "";
            const requirePlannerFocus = () => until(() => {
                const window = focus();
                // A fresh Play Store image can show a System UI ANR during first-boot initialization.
                // Close only that system dialog. The Development Activity must subsequently obtain focus.
                if (window.includes("Application Not Responding: com.android.systemui")) {
                  const closed = tapSystemControl(adb, /resource-id="android:id\/aerr_close"|text="Close app"/i);
                  if (!closed) tapSystemControl(adb, /resource-id="android:id\/aerr_wait"|text="Wait"/i);
                } else if (window.includes("com.google.android.apps.nexuslauncher/")) {
                  adb("shell", "am", "start", "-W", "--user", "0", "-n", appId + "/.MainActivity");
                }
                return window.includes(appId + "/");
              }, "Expected the planner window to hold Android focus", 90000);
            const launch = action => withForegroundPlanner(adb, action);
            const enable = page => page.getByRole("button", { name: "Enable Android reminders", exact: true });
            const stop = page => page.getByRole("button", { name: "Stop Android reminders", exact: true });
            const pairing = page => page.getByRole("button", { name: "Check Android pairing", exact: true });
            const ownerNotice = page => page.getByRole("status").filter({ hasText: /owner.*re-pair/i });
            const permission = "android.permission.POST_NOTIFICATIONS";
            const granted = value => assert.match(adb("shell", "dumpsys", "package", appId),
              new RegExp("android\\.permission\\.POST_NOTIFICATIONS: granted=" + value + "\\b"));
            const posts = () => adb("shell", "cmd", "notification", "list").split(/\r?\n/).filter(line => line.includes("|" + appId + "|"));
            const receipts = () => bytes(["exec-out", "run-as", appId, "cat", ledger]);
            const pendingBytes = () => Number(adb("shell", "run-as", appId, "stat", "-c", "%s",
              "no_backup/planner-post-receipts-v1.bin"));
            let ambiguous;
            const expectedReceipts = (...ids) => expectedLedger([scope.workspaceId, userId, device.deviceId],
              ...(ambiguous ? [ambiguous.occurrencePublicId] : []), ...ids);
            let claimed;
            let stoppedDue;
            // The history and per-package statistics also contain the tag after cancellation.
            const armed = () => /^\s*tag=\*walarm\*:klaxon-development-reminders\s*$/m.test(adb("shell", "dumpsys", "alarm"));
            await launch(async page => {
              await page.getByRole("button", { name: "Sign in", exact: true }).click();
              await page.getByRole("link", { name: "Tasks", exact: true }).first().waitFor();
              await delay(1500);
              assert.equal(await enable(page).count(), 0);
              adb("shell", "run-as", appId, "test", "!", "-e", ledger);
            });
            adb("shell", "am", "force-stop", appId);
            assert.match(adb("install", "-t", instrumentation), /Success/);
            if (!reboot && !idle) ambiguous = await targetFor(Date.now() + 90000);
            const args = Object.entries({ ...paired, ...(ambiguous && { consumed: ambiguous.occurrencePublicId }) })
              .flatMap(([k, v]) => ["-e", k, String(v)]);
            try {
              const provisioned = adb("shell", "am", "instrument", "-w", "-r", ...args, driverId + "/" + appId + "." + driver);
              assert.ok(provisioned.includes("INSTRUMENTATION_RESULT: pair=provisioned"));
              const postPublicKey = /^INSTRUMENTATION_RESULT: postPublicKey=([A-Za-z0-9+/]{392})\r?$/m.exec(provisioned)?.[1];
              assert.equal(postPublicKey?.length, 392);
              assert.equal(await admin.function("nativeReminders:setDevice", undefined,
                { ...binding, subscriptionRevision: web.revision, expectedRevision: 0, active: true, postPublicKey }), paired.deviceRevision);
              if (ambiguous) assert.equal(await admin.function("nativeReminders:assign", undefined, ambiguous), true);
            } finally {
              assert.equal(adb("uninstall", driverId), "Success");
            }
            await launch(async page => {
              page.setDefaultTimeout(25000);
              async function consent(stage) {
                try {
                  await enable(page).click();
                  console.log(stage);
                } catch (error) {
                  throw new Error(stage + " failed. " + JSON.stringify({ focus: focus(),
                    status: await page.getByRole("status").allTextContents(),
                    controls: await page.getByRole("button").allTextContents() }), { cause: error });
                }
              }
              await requirePlannerFocus();
              if (idle) {
                adb("shell", "pm", "grant", "--user", "0", appId, permission);
                granted(true);
                await traffic.measure(page, adb, enable(page), stop(page));
                return;
              }
              await consent("Request Android permission");
              try {
                await until(() => tapSystemControl(adb, /resource-id="[^"]*permissioncontroller:id\/permission_allow_button"/),
                  "Expected Android foreground notification permission dialog", 30000);
              } catch (error) {
                const status = await page.getByRole("status").allTextContents();
                throw new Error("Permission dialog check failed. " + JSON.stringify({ focus: focus(), status }), { cause: error });
              }
              await consent("Enable reminders after the Android permission dialog");
              await stop(page).waitFor();
              granted(true);
              assert.deepEqual(await history(), []);
              const emptyOutbox = pendingBytes();
              const reporting = relay.loseFirstMutationResponse("nativeReminders:reportPost");
              if (!reboot) {
                const released = await targetFor(Date.now() + 20000);
                assert.equal(await admin.function("nativeReminders:assign", undefined, released), true);
                await until(armed, "Expected the listener before route release");
                await admin.function("nativeReminders:release", undefined, released);
                await until(() => !armed(), "Expected route release to cancel its listener");
              }
              const occurrence = await assign(Date.now() + 18000);
              await until(armed, "Expected an Android listener alarm");
              await until(() => posts().length === 1, "Expected one Android notification", 318000);
              const expected = expectedReceipts(occurrence);
              assert.deepEqual(receipts(), expected);
              const [first] = posts();
              claimed = occurrence;
              await until(() => reporting().matches >= 2, "Expected Android to retry its lost report response");
              assert.equal(reporting().dropped, true);
              assert.equal(reporting().matches, 2);
              assert.ok(reporting().retryAfterMs >= 1800, "Expected the foreground reporter's two-second backoff");
              await until(() => pendingBytes() === emptyOutbox, "Expected Android to remove its confirmed report");
              const [item, ...extra] = await history();
              assert.deepEqual(extra, []);
              assert.equal(item?.occurrencePublicId, occurrence);
              assert.equal(item.channel, "native");
              assert.equal(item.status, "acknowledged");
              assert.ok(Number.isSafeInteger(item.androidPostedAt));
              assert.equal(item.acceptedAt, undefined);
              const reminders = page.getByRole("link", { name: "Reminders", exact: true });
              if (!await reminders.first().isVisible()) await page.getByRole("button", { name: "More", exact: true }).click();
              await reminders.first().click();
              await page.getByRole("button", { name: "Delivery settings", exact: true }).click();
              await page.getByRole("button", { name: "Delivery history", exact: true }).click();
              const nativeRow = page.getByText("Android reported a posted notification", { exact: true });
              await nativeRow.waitFor();
              assert.equal(await nativeRow.count(), 1);
              await page.getByRole("link", { name: "Tasks", exact: true }).first().click();
              console.log("Observed one OS notification, lost its committed receipt response, and observed one native history row after retry.");
              if (reboot) {
                stoppedDue = Date.now() + 120000;
                await assign(stoppedDue);
                await until(armed, "Expected a live listener to exercise the OS reboot");
                return;
              }
              const offlineDue = Date.now() + 18000;
              await assign(offlineDue);
              await until(armed, "Expected an alarm before disconnect");
              route.remove();
              relay.disconnect();
              await page.getByText("Offline. Task changes are paused.", { exact: true }).waitFor();
              await stop(page).waitFor({ state: "hidden" });
              assert.equal(await enable(page).count(), 0);
              assert.equal(await pairing(page).count(), 0);
              assert.equal(await ownerNotice(page).count(), 0);
              await until(() => !armed(), "Expected disconnect to cancel the pending Android listener");
              assert.ok(Date.now() < offlineDue, "The offline listener must disappear before its due time");
              await delay(Math.max(0, offlineDue - Date.now()) + 3000);
              assert.deepEqual(posts(), [first]);
              assert.deepEqual(receipts(), expected);
              assert.deepEqual(await history(), [item]);
              relay.restore();
              route.restore();
              // The fixture issues one-minute access tokens. A refresh interrupted by the cut expires
              // the planner session. Resume through its normal Sign in control after restoring the route.
              const signIn = page.getByRole("button", { name: "Sign in", exact: true });
              await until(async () => await signIn.isVisible() || await enable(page).isVisible(),
                "Expected a confirmed planner or sign-in screen after reconnect");
              if (await signIn.isVisible()) {
                const input = "cache/p0-local-input.json";
                adb("shell", "run-as", appId, "test", "!", "-e", input);
                providePlannerSignIn(bytes, { ...credentials, owner: userId });
                try {
                  await signIn.click();
                  await enable(page).waitFor();
                } finally {
                  // A successful protected resume leaves the fresh-sign-in input unused.
                  adb("shell", "run-as", appId, "rm", "-f", input);
                }
              }
              assert.equal(await ownerNotice(page).count(), 0);
              assert.equal(armed(), false);
              await consent("Enable reminders after reconnect");
              await stop(page).waitFor();
              stoppedDue = Date.now() + 45000;
              await assign(stoppedDue);
              await until(armed, "Expected a listener before Android permission withdrawal");
              assert.deepEqual(posts(), [first]);
              assert.deepEqual(receipts(), expected);
            });
            if (idle) return;
            if (reboot) {
              const sessions = () => admin.function("public:listSessions", "auth", { userId });
              await checkGuestReboot({ adb, url, route, launch, enable, posts, receipts, expectedReceipts,
                armed, until, assign, claimed, stoppedDue, sessions, focus, requirePlannerFocus });
            } else {
              const pid = () => adb("shell", "sh", "-c", "'pidof " + appId + " || true'");
              const originalPid = pid();
              assert.match(originalPid, /^\d+$/);
              await requirePlannerFocus();
              granted(true);
              assert.ok(armed() && Date.now() < stoppedDue);
              adb("shell", "pm", "revoke", "--user", "0", appId, permission);
              granted(false);
              await until(() => !armed(), "Expected permission withdrawal to cancel the listener");
              assert.ok(Date.now() < stoppedDue);
              const remainingPid = pid();
              console.log("POST_NOTIFICATIONS withdrawn. Previous PID", originalPid, "current PID", remainingPid || "(none)");
              await until(() => posts().length === 0, "Expected Android to clear its previous notification");
              await launch(async page => {
                await requirePlannerFocus();
                await page.getByRole("link", { name: "Tasks", exact: true }).first().waitFor();
                await enable(page).waitFor();
                assert.equal(await stop(page).count(), 0);
                // No new opt-in or grant while the old assignment crosses its deadline.
                assert.ok(Date.now() < stoppedDue, "Observe the denied foreground planner before the deadline");
                do {
                  granted(false);
                  assert.equal(armed(), false);
                  assert.deepEqual(posts(), []);
                  assert.deepEqual(receipts(), expectedReceipts(claimed));
                  await delay(500);
                } while (Date.now() < stoppedDue + 2500);
                assert.deepEqual(receipts(), expectedReceipts(claimed));
                assert.deepEqual(posts(), []);
                assert.deepEqual((await history()).map(row => row.occurrencePublicId), [claimed]);
                console.log("Denied planner PID", pid(), "crossed the deadline without a new claim, post or history row.");
                const freshDue = Date.now() + 45000;
                const fresh = await assign(freshDue);
                // Restore at the OS level, as a user can in system settings. A separate planner click is required.
                adb("shell", "pm", "grant", "--user", "0", appId, permission);
                granted(true);
                await delay(2500);
                assert.equal(armed(), false);
                assert.equal(await enable(page).isVisible(), true);
                assert.deepEqual(receipts(), expectedReceipts(claimed));
                await enable(page).click();
                await stop(page).waitFor();
                await until(armed, "Expected explicit consent to arm the fresh assignment");
                // Android may batch set() well past the requested trigger time.
                let nextDiagnostic = freshDue + 10000;
                await until(async () => {
                  if (posts().length === 1) return true;
                  if (Date.now() >= nextDiagnostic) {
                    const alarm = adb("shell", "dumpsys", "alarm").split(/\r?\n/);
                    const tag = alarm.findIndex(line => /^\s*tag=\*walarm\*:klaxon-development-reminders\s*$/.test(line));
                    const controls = await page.getByRole("button", { name: /Android reminders|pairing|reminder check|sign in/i }).allTextContents();
                    console.log("Waiting for fresh post", { msPastDue: Date.now() - freshDue, focus: focus(),
                      controls, status: await page.getByRole("status").allTextContents(), receiptBytes: receipts().length,
                      listener: tag < 0 ? [] : alarm.slice(tag, tag + 6).map(line => line.trim()) });
                    nextDiagnostic += 30000;
                  }
                  return false;
                }, "Expected the fresh post within the five-minute foreground delivery window", freshDue + 300000 - Date.now());
                const afterConsent = posts();
                const expected = expectedReceipts(claimed, fresh);
                assert.deepEqual(receipts(), expected);
                let rows;
                await until(async () => (rows = await history()).length === 2, "Expected the fresh native receipt");
                assert.deepEqual(rows.map(row => row.occurrencePublicId), [fresh, claimed]);
                assert.ok(rows.every(row => row.channel === "native" && Number.isSafeInteger(row.androidPostedAt)));
                const ownerDue = Date.now() + 20000;
                await assign(ownerDue);
                await until(armed, "Expected a listener before owner withdrawal");
                await mutate("nativeReminders:setEnabled", { ...scope, ...change(ownerGrant.revision), enabled: false });
                await ownerNotice(page).waitFor();
                await pairing(page).waitFor();
                assert.equal(await stop(page).count(), 0);
                assert.equal(await enable(page).count(), 0);
                await until(() => !armed(), "Expected owner withdrawal to cancel the listener");
                assert.ok(Date.now() < ownerDue);
                await pairing(page).click();
                await ownerNotice(page).waitFor();
                await pairing(page).waitFor();
                await delay(Math.max(0, ownerDue - Date.now()) + 3000);
                assert.equal(armed(), false);
                assert.deepEqual(posts(), afterConsent);
                assert.deepEqual(receipts(), expected);
                assert.deepEqual(await history(), rows);
                console.log("Fresh opt-in produced a post and a second history row. Owner withdrawal and its deadline left history unchanged.");
              });
            }
          }), relay.port), traffic?.observeDownstream);
      });
    }, 3230);
  } finally {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^p6plan-[a-z0-9]+$/i);
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
  }
});
