// Check on an Android emulator that Klaxon Planner's reminder alerts ring with the app closed and after a restart.
//
// The planner hands its reminders to the phone while it is open and signed in. An emulator cannot sign in, so this
// driver writes the saved plan itself, as root, into the app's private storage of a rootable (AOSP "default") system
// image, and then lets Android do the rest: the exact alarm, the notification, its buttons and the restart. It never
// opens the planner after writing the plan, since a signed-out planner would rightly clear it.
//
//   node apps/native/smoke/android-alerts.mjs --sdk <SDK with emulator, platform-tools and the image> \
//     --apk <x86_64 planner APK> --origin https://<deployment>.convex.cloud [--image android-35] [--out <directory>]
//
// It starts its own disposable emulator on port 5582, with an adb server of its own, and stops both when done.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { androidOwnerPackage } from "../package-android-planner.mjs";

const { values: options } = parseArgs({ options: {
  sdk: { type: "string" }, apk: { type: "string" }, origin: { type: "string" },
  image: { type: "string", default: "android-35" }, out: { type: "string" },
} });
assert.ok(options.sdk && options.apk && options.origin, "Give --sdk, --apk and --origin");
const sdk = resolve(options.sdk);
const appId = androidOwnerPackage(options.origin).applicationId;
const receiver = appId + "/dev.klaxon.v2.alerts.AlertReceiver";
const activity = appId + "/dev.klaxon.v2.ownercandidate.MainActivity";
const exe = process.platform === "win32" ? ".exe" : "";
// Inside the range an adb server looks for emulators in, so a restarted server finds this one again.
const port = 5582;
const serial = "emulator-" + port;
// Its own adb server: another adb on this computer, of another version, would restart a shared one mid-run.
const adbServerPort = "5097";
const scope = "smoke-user/smoke-workspace";
const results = [];

function check(name, passed, detail) {
  results.push({ name, passed: Boolean(passed), detail });
  console.log((passed ? "ok   " : "FAIL ") + name + (detail === undefined ? "" : " " + JSON.stringify(detail)));
}

async function until(condition, seconds, every = 1000) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    let value;
    try { value = await condition(); } catch { value = undefined; }
    if (value || Date.now() >= deadline) return value;
    await delay(every);
  }
}

const root = await mkdtemp(join(tmpdir(), "klaxon-alert-emulator-"));
const home = join(root, "home");
const avds = join(home, "avd");
const name = "klaxon_alerts_" + randomBytes(6).toString("hex");
const env = { ...process.env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, ANDROID_USER_HOME: home, ANDROID_EMULATOR_HOME: home, ANDROID_AVD_HOME: avds,
  ANDROID_ADB_SERVER_PORT: adbServerPort };
const adbRaw = (args, input) => execFileSync(join(sdk, "platform-tools/adb" + exe), ["-s", serial, ...args],
  { env, input, timeout: 60_000, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
const adb = (...args) => adbRaw(args).toString().trim();
const shell = command => adb("shell", command);
let emulator;

async function screenshot(file) {
  if (!options.out) return;
  await mkdir(options.out, { recursive: true });
  await writeFile(join(options.out, file), adbRaw(["exec-out", "screencap", "-p"]));
}

const pid = () => shell(`pidof ${appId} || true`);
const deviceNow = () => Number(shell("date +%s%3N"));
/**
 * The reminder notifications now posted, by title. Android prints each record's extras with android.title; a record
 * on its way out is listed for a moment without one.
 */
function posted() {
  const dump = shell("dumpsys notification --noredact");
  const records = dump.split(/\n(?=\s*NotificationRecord\()/).filter(record => record.includes("pkg=" + appId));
  return records.filter(record => /android\.title=(?:String|SpannableString) \(.+\)/.test(record)).map(record => ({
    title: /android\.title=(?:String|SpannableString) \((.*)\)/.exec(record)?.[1] ?? "",
    channel: /channel=(klaxon-planner-[a-z]+)/.exec(record)?.[1] ?? /mChannelId=(klaxon-planner-[a-z]+)/.exec(record)?.[1] ?? "",
    actions: Array.from(record.matchAll(/\[\d+\] "([^"]+)" ->/g), match => match[1]),
    visibility: /vis=([A-Z]+)/.exec(record)?.[1] ?? "",
  }));
}
/** The app's alarm as Android holds it: when it fires and whether it is exact. */
function alarm() {
  const dump = shell("dumpsys alarm");
  // Each pending alarm starts "RTC_WAKEUP #3: Alarm{… <package>}" with its tag on the next line. The last one's
  // block runs on into the dump's history of past alarms, so only an entry's own first lines are read.
  const entry = dump.split(/\n(?=\s*(?:RTC_WAKEUP|RTC|ELAPSED_WAKEUP|ELAPSED) #\d+:)/).map(block => block.split("\n").slice(0, 3).join("\n"))
    .find(block => block.split("\n")[0].includes(appId + "}") && block.includes("tag=*walarm*:dev.klaxon.v2.alerts.RING"));
  if (!entry) return undefined;
  // "Alarm{82632cd type 0 origWhen 1796410647205 whenElapsed 96776 <package>}", then "window=0" for an exact alarm.
  return { at: Number(/origWhen (\d+)/.exec(entry)?.[1] ?? NaN), exact: /\bwindow=0\b/.test(entry),
    allowed: /exactAllowReason=(\w+)/.exec(entry)?.[1] };
}
const book = () => JSON.parse(shell(`cat /data/user/0/${appId}/no_backup/alerts/alerts.json`));

async function writeBook(json) {
  const uid = /uid:(\d+)/.exec(shell(`pm list packages -U --user 0 ${appId}`))?.[1];
  assert.ok(uid, "Expected the planner to be installed");
  const directory = `/data/user/0/${appId}/no_backup/alerts`;
  adbRaw(["shell", `mkdir -p ${directory} && cat > ${directory}/alerts.json`], JSON.stringify(json));
  shell(`chown -R ${uid}:${uid} /data/user/0/${appId}/no_backup && chmod 700 ${directory} && chmod 600 ${directory}/alerts.json && restorecon -R /data/user/0/${appId}/no_backup`);
}

/** Restarts the device's adb daemon as root. Just after a boot the daemon can refuse once, so this asks until it holds. */
function becomeRoot() {
  return until(() => {
    try { adb("root"); } catch { /* Not ready yet, or restarting. */ }
    return shell("id -u") === "0";
  }, 90, 2000);
}

/** Stops the app's process the way Android does when it needs memory: no force-stop, so its alarm stays. */
async function killProcess() {
  shell("input keyevent KEYCODE_HOME");
  await delay(1000);
  const current = pid();
  if (current) shell(`kill -9 ${current.split(/\s+/).join(" ")}`);
  assert.ok(await until(() => pid() === "", 10), "Expected the planner's process to be gone");
}

async function tapNotificationButton(label) {
  shell("cmd statusbar expand-notifications");
  await delay(2500);
  const nodes = adb("shell", "-tt", "uiautomator", "dump", "/dev/tty").match(/<node\b[^>]*>/g) ?? [];
  const node = nodes.find(text => new RegExp(`text="${label}"`, "i").test(text));
  const bounds = node && /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
  if (!bounds) return false;
  const [left, top, right, bottom] = bounds.slice(1).map(Number);
  shell(`input tap ${(left + right) >> 1} ${(top + bottom) >> 1}`);
  await delay(1500);
  shell("cmd statusbar collapse");
  return true;
}

try {
  const image = `system-images/${options.image}/default/x86_64/`;
  await mkdir(join(avds, name + ".avd"), { recursive: true });
  await writeFile(join(avds, name + ".ini"), `avd.ini.encoding=UTF-8\npath=${join(avds, name + ".avd")}\ntarget=${options.image}\n`);
  await writeFile(join(avds, name + ".avd", "config.ini"), [
    "AvdId=" + name, "abi.type=x86_64", "hw.cpu.arch=x86_64", "tag.id=default", "image.sysdir.1=" + image,
    "hw.lcd.width=1080", "hw.lcd.height=1920", "hw.lcd.density=420", "disk.dataPartition.size=2G", "hw.ramSize=2048",
    "hw.gpu.enabled=yes", "hw.keyboard=yes",
  ].join("\n") + "\n");
  emulator = spawn(join(sdk, "emulator/emulator" + exe), ["-avd", name, "-port", String(port), "-no-window", "-no-snapshot",
    "-no-audio", "-no-metrics", "-no-boot-anim", "-gpu", "swiftshader_indirect"], { env, stdio: ["ignore", "ignore", "inherit"] });
  emulator.on("error", () => {});
  const booted = () => adb("shell", "getprop", "sys.boot_completed") === "1";
  assert.ok(await until(booted, 420), "Expected the emulator to boot");
  assert.ok(await becomeRoot(), "Expected a rootable system image");
  console.log("Android", shell("getprop ro.build.version.release"), "API", shell("getprop ro.build.version.sdk"));
  shell("settings put global heads_up_notifications_enabled 1");
  shell("input keyevent KEYCODE_WAKEUP");
  shell("wm dismiss-keyguard");

  adb("install", "-r", resolve(options.apk));
  shell(`pm grant ${appId} android.permission.POST_NOTIFICATIONS`);
  // Opened once, signed out: an app that was never opened is "stopped" and Android starts nothing in it.
  shell(`am start -n ${activity}`);
  await delay(12_000);
  await screenshot("1-signed-out.png");
  check("the signed-out planner keeps no plan", shell(`ls /data/user/0/${appId}/no_backup/alerts 2>/dev/null || true`) === "");
  await killProcess();

  const start = deviceNow();
  const reminder = (id, title, priority, at, more = {}) => ({ id: "o-" + id, reminder: id, revision: 1, title, priority, at, repeats: false, ...more });
  const normalAt = start + 40_000;
  const urgentAt = start + 80_000;
  const afterRebootAt = start + 330_000;
  await writeBook({ plan: { scope, workspace: "smoke", items: [
    reminder("r-normal", "Smoke normal reminder", "normal", normalAt, { description: "Rings with the app closed." }),
    reminder("r-urgent", "Smoke urgent reminder", "urgent", urgentAt),
    reminder("r-reboot", "Smoke reminder after restart", "low", afterRebootAt),
  ] }, rung: [], actions: [], shown: [], settings: { enabled: true }, asked: true });
  // Android tells the app the clock changed. The receiver arms the alarm from the saved plan, with no window open.
  shell(`am broadcast -a android.intent.action.TIME_SET -n ${receiver}`);
  const armed = await until(() => alarm(), 15);
  check("the saved plan arms one exact alarm for the next reminder", armed && Math.abs(armed.at - normalAt) < 1000 && armed.exact, armed);
  await killProcess();
  check("no notification before its time", posted().length === 0, posted());

  // ---- With the app's process dead ----
  const normal = await until(() => posted().find(item => item.title === "Smoke normal reminder"), 70, 500);
  const normalLate = deviceNow() - normalAt;
  check("the normal reminder is posted at its time with the process dead", normal && normalLate >= 0 && normalLate < 15_000, { late: normalLate });
  check("on the normal channel, with Snooze and Done", normal?.channel === "klaxon-planner-normal"
    && normal.actions.join("|") === "Snooze 10 min|Done", normal);
  check("and its text is private on a locked screen", normal?.visibility === "PRIVATE", normal?.visibility);
  await screenshot("2-normal-posted.png");
  const urgent = await until(() => posted().find(item => item.title === "Smoke urgent reminder"), 70, 500);
  const urgentLate = deviceNow() - urgentAt;
  check("the urgent reminder follows at its own time, on the urgent channel", urgent?.channel === "klaxon-planner-urgent"
    && urgentLate >= 0 && urgentLate < 15_000, { late: urgentLate, urgent });
  await delay(1500);
  await screenshot("3-urgent-heads-up.png");

  // ---- The notification's own buttons, still without the planner ----
  await killProcess();
  shell("cmd statusbar expand-notifications");
  await delay(2500);
  await screenshot("4-shade.png");
  shell("cmd statusbar collapse");
  const snoozedAt = deviceNow();
  check("Snooze 10 min is on the notification", await tapNotificationButton("Snooze 10 min"));
  const afterSnooze = await until(() => { const saved = book(); return saved.actions.length === 1 ? saved : undefined; }, 15);
  const snooze = afterSnooze?.actions[0];
  check("Snooze is recorded for the planner and moves the reminder ten minutes on", snooze?.kind === "snooze"
    && snooze.scope === scope && ["r-normal", "r-urgent"].includes(snooze.reminder)
    && Math.abs(snooze.until - (snoozedAt + 600_000)) < 20_000 && /^[0-9a-f-]{36}$/.test(snooze.key), snooze);
  const other = snooze?.reminder === "r-normal" ? "Smoke urgent reminder" : "Smoke normal reminder";
  check("its notification is gone and the other stays", await until(() => posted().map(item => item.title).join("|") === other, 10),
    posted().map(item => item.title));
  check("Done is on the other notification", await tapNotificationButton("Done"));
  const afterDone = await until(() => { const saved = book(); return saved.actions.length === 2 ? saved : undefined; }, 15);
  check("Done is recorded for the planner", afterDone?.actions[1].kind === "done" && afterDone.actions[1].reminder !== snooze?.reminder,
    afterDone?.actions[1]);
  check("no notification is left", await until(() => posted().length === 0, 10), posted().map(item => item.title));
  const rearmed = alarm();
  check("the alarm is armed for the next reminder", rearmed && Math.abs(rearmed.at - afterRebootAt) < 1000, rearmed);

  // ---- After a restart ----
  await killProcess();
  const bootId = shell("cat /proc/sys/kernel/random/boot_id");
  adb("reboot");
  await delay(5000);
  assert.ok(await until(() => booted() && shell("cat /proc/sys/kernel/random/boot_id") !== bootId, 420), "Expected a new boot");
  assert.ok(await becomeRoot(), "Expected root again after the restart");
  shell("input keyevent KEYCODE_WAKEUP");
  shell("wm dismiss-keyguard");
  const afterBoot = deviceNow();
  check("the restart finished before the third reminder's time", afterBoot < afterRebootAt - 5000, { early: afterRebootAt - afterBoot });
  const bootAlarm = await until(() => alarm(), 60);
  check("after the restart Android started the receiver, which armed the alarm again", bootAlarm && Math.abs(bootAlarm.at - afterRebootAt) < 1000, bootAlarm);
  check("the planner was not opened", !shell("dumpsys activity activities").includes("mResumedActivity: ActivityRecord{") || !shell("dumpsys activity activities | grep mResumedActivity").includes(appId));
  const third = await until(() => posted().find(item => item.title === "Smoke reminder after restart"), Math.max(30, (afterRebootAt - deviceNow()) / 1000 + 30), 500);
  const thirdLate = deviceNow() - afterRebootAt;
  check("the low priority reminder is posted at its time after the restart", third?.channel === "klaxon-planner-quiet"
    && thirdLate >= 0 && thirdLate < 15_000, { late: thirdLate, third });
  shell("cmd statusbar expand-notifications");
  await delay(2500);
  await screenshot("5-after-restart.png");
  shell("cmd statusbar collapse");
  const last = book();
  check("the snoozed reminder waits for its new time and the answers wait for the planner", last.actions.length === 2
    && last.rung.some(entry => entry.reminder === "r-reboot"), { actions: last.actions.map(action => action.kind), rung: last.rung.length });
  const final = alarm();
  check("and the alarm is armed for the snoozed reminder", final && Math.abs(final.at - snooze.until) < 1000, final);

  // ---- The planner itself, signed out ----
  // Opened without a session, the page tells the phone that nothing of that account may ring. This is the page's
  // command going through Rust to the Kotlin plugin and into the same book.
  shell(`am start -n ${activity}`);
  const cleared = await until(() => { const saved = book(); return saved.plan === null ? saved : undefined; }, 40);
  check("opening the signed-out planner clears the plan", cleared?.plan === null && cleared.rung.length === 0, cleared && { plan: cleared.plan, rung: cleared.rung.length });
  check("keeps the answers for their own account", cleared?.actions.length === 2, cleared?.actions.map(action => action.kind));
  check("takes that account's notification down", await until(() => posted().length === 0, 10), posted().map(item => item.title));
  check("and cancels the alarm", await until(() => alarm() === undefined, 10), alarm());
  await screenshot("6-signed-out-again.png");
} catch (error) {
  check("ran to the end", false, String(error?.stack ?? error));
  try { await screenshot("error.png"); } catch { /* The emulator may be gone. */ }
} finally {
  try { adb("emu", "kill"); } catch { /* Not running. */ }
  await delay(3000);
  emulator?.kill();
  try { execFileSync(join(sdk, "platform-tools/adb" + exe), ["kill-server"], { env, timeout: 15_000, stdio: "ignore" }); } catch { /* Already gone. */ }
  if (options.out) {
    await mkdir(options.out, { recursive: true });
    await writeFile(join(options.out, "report.json"), JSON.stringify(results, null, 2));
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
const failed = results.filter(result => !result.passed);
if (failed.length) {
  console.error("Failed: " + failed.map(result => result.name).join("; "));
  process.exit(1);
}
console.log(`Passed ${results.length} alert checks`);
