import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { appId } from "../package-android-development.mjs";

// The caller owns one already paired installation. Leave its Activity running and its second
// listener armed until adb reboot, so force-stop or a deliberate disconnect cannot mask boot behavior.
export async function checkGuestReboot({ adb, url, route, launch, enable, posts, receipts, expectedReceipts,
  armed, until, assign, claimed, stoppedDue, sessions, focus, requirePlannerFocus }) {
  const bootId = () => adb("shell", "cat", "/proc/sys/kernel/random/boot_id");
  const uid = () => adb("shell", "pm", "list", "packages", "-U", "--user", "0", appId);
  const fileDigest = path => {
    const hex = adb("shell", "run-as", appId, "sha256sum", path).split(/\s+/)[0];
    assert.match(hex, /^[0-9a-f]{64}$/);
    return hex;
  };
  const signInInputAbsent = () => adb("shell", "run-as", appId, "test", "!", "-e", "cache/p0-local-input.json");
  const sessionSlot = "no_backup/localprovider-hosted-" + createHash("sha256").update(url).digest("hex") + ".bin";
  const pairSlot = "no_backup/planner-reminder-pair-v1.bin";
  const oldBoot = bootId();
  assert.match(oldBoot, /^[0-9a-f-]{36}$/);
  const oldUid = uid();
  assert.ok(oldUid.startsWith("package:" + appId + " uid:") && /uid:\d+$/.test(oldUid));
  const pairDigest = fileDigest(pairSlot);
  const originalSessions = await sessions();
  assert.equal(originalSessions.length, 2, "Expected the controller and planner sessions");
  const sessionIds = rows => rows.map(row => row.sessionId).sort();
  signInInputAbsent();
  assert.equal(posts().length, 1);
  assert.deepEqual(receipts(), expectedReceipts(claimed));
  assert.ok(armed() && Date.now() < stoppedDue, "Pending alarm must still be armed immediately before reboot");
  adb("reboot");
  await until(() => {
    try {
      return adb("shell", "getprop", "sys.boot_completed") === "1" && bootId() !== oldBoot;
    } catch {
      return false; // The same fixture console/transport goes offline during the guest reboot.
    }
  }, "Expected Android to complete a new guest boot", 300000);
  const newBoot = bootId();
  assert.match(newBoot, /^[0-9a-f-]{36}$/);
  assert.notEqual(newBoot, oldBoot);
  console.log("Android guest boot ID", oldBoot, "->", newBoot);
  assert.equal(adb("shell", "getprop", "ro.build.version.sdk"), "36");
  assert.equal(adb("shell", "settings", "get", "global", "airplane_mode_on"), "1");
  assert.match(adb("shell", "dumpsys", "connectivity"), /Active default network: (?:none|null)/);
  if (!adb("reverse", "--list").split(/\r?\n/).some(line => line.trim().split(/\s+/)[1] === "tcp:3230")) route.restore();
  adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
  adb("shell", "wm", "dismiss-keyguard");
  assert.equal(uid(), oldUid);
  assert.equal(fileDigest(pairSlot), pairDigest);
  const beforeResume = fileDigest(sessionSlot);
  signInInputAbsent();
  const assertStopped = () => {
    assert.equal(adb("shell", "sh", "-c", "'pidof " + appId + " || true'"), "");
    assert.equal(armed(), false);
    assert.deepEqual(posts(), []);
    assert.deepEqual(receipts(), expectedReceipts(claimed));
  };
  assertStopped();
  assert.ok(Date.now() < stoppedDue, "Observe the running guest on both sides of the missed alarm");
  while (Date.now() <= stoppedDue + 5000) {
    await delay(2000);
    assertStopped();
  }
  console.log("Stopped planner crossed the armed deadline with no process, listener, notification or new receipt.");
  await launch(async page => {
    await page.getByRole("link", { name: "Inbox", exact: true }).first().waitFor({ timeout: 60000 });
    await enable(page).waitFor();
    signInInputAbsent();
    assert.notEqual(fileDigest(sessionSlot), beforeResume);
    assert.deepEqual(sessionIds(await sessions()), sessionIds(originalSessions));
    assert.equal(fileDigest(pairSlot), pairDigest);
    console.log("Post-reboot window before opt-in:", focus());
    await requirePlannerFocus();
    const permission = () => adb("shell", "dumpsys", "package", appId).split(/\r?\n/)
      .find(row => row.includes("android.permission.POST_NOTIFICATIONS: granted="))?.trim();
    assert.match(permission() ?? "", /granted=true/);
    const fresh = await assign(Date.now() + 35000);
    await delay(2500);
    assert.equal(armed(), false, "Opening the signed-in planner must leave scheduling off");
    assert.deepEqual(posts(), []);
    assert.deepEqual(receipts(), expectedReceipts(claimed));
    const stop = page.getByRole("button", { name: "Stop Android reminders", exact: true });
    const optIn = async () => {
      await requirePlannerFocus();
      await enable(page).click();
      try {
        await stop.waitFor();
      } catch (cause) {
        throw new Error("Post-reboot opt-in failed. " + JSON.stringify({ focus: focus(), permission: permission(),
          status: await page.getByRole("status").allTextContents(),
          controls: await page.getByRole("button", { name: /Android reminders|pairing|reminder check/i }).allTextContents(),
          webView: await page.evaluate(() => ({ hidden: document.hidden, focus: document.hasFocus() })) }), { cause });
      }
    };
    await optIn();
    await until(armed, "Expected fresh opt-in to arm the future assignment");
    await until(() => posts().length === 1, "Expected one post after fresh opt-in");
    const onlyPost = posts();
    assert.deepEqual(receipts(), expectedReceipts(claimed, fresh));
    // Force a second authenticated schedule read for the same pair and outstanding assignments.
    await stop.click();
    await optIn();
    await delay(3500);
    assert.equal(armed(), false);
    assert.deepEqual(posts(), onlyPost);
    assert.deepEqual(receipts(), expectedReceipts(claimed, fresh));
    console.log("Same UID and sessions, sealed pair unchanged, protected session rotated. One fresh post and exact 96-byte ledger.");
  });
}
