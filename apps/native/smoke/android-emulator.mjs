import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const port = 5584;
export const serial = "emulator-" + port;

export function focus(adb) {
  return adb("shell", "dumpsys", "window").split(/\r?\n/).find(line => line.includes("mCurrentFocus="))?.trim() ?? "";
}

export function visibleNodes(adb) {
  // ADB's noninteractive shell does not carry the XML written to /dev/tty.
  return adb("shell", "-tt", "uiautomator", "dump", "/dev/tty").match(/<node\b[^>]*>/g) ?? [];
}

export function tapNode(adb, node, window) {
  const bounds = node && /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
  if (!bounds || focus(adb) !== window) return false;
  const [left, top, right, bottom] = bounds.slice(1).map(Number);
  if (right <= left || bottom <= top) return false;
  adb("shell", "input", "tap", String((left + right) >> 1), String((top + bottom) >> 1));
  return true;
}

export function dismissFirstBootDialog(adb, window = focus(adb)) {
  if (window.endsWith(" Application Not Responding: com.android.systemui}")) {
    tapNode(adb, visibleNodes(adb).find(node => node.includes('resource-id="android:id/aerr_close"')), window);
  }
}

async function requireFree(port) {
  const server = createServer().listen(port, "127.0.0.1", { exclusive: true });
  await once(server, "listening");
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

export async function withEmulator(root, sdk, action) {
  const name = "klaxon_p6_" + randomBytes(8).toString("hex");
  const home = join(root, "emulator-home");
  const avds = join(home, "avd");
  const path = join(avds, name + ".avd");
  const pidFile = join(home, "fixture.pid");
  const image = "system-images/android-36/google_apis_playstore/x86_64/";
  await mkdir(path, { recursive: true });
  await writeFile(join(avds, name + ".ini"), `avd.ini.encoding=UTF-8\npath=${path}\ntarget=android-36\n`);
  await writeFile(join(path, "config.ini"), [
    "AvdId=" + name, "abi.type=x86_64", "hw.cpu.arch=x86_64", "tag.id=google_apis_playstore",
    "image.sysdir.1=" + image, "hw.lcd.width=1080", "hw.lcd.height=1920", "hw.lcd.density=420",
    "disk.dataPartition.size=4G", "hw.ramSize=3072", "hw.gpu.enabled=yes", "PlayStore.enabled=true",
    "hw.wifi=no", "hw.gsmModem=no",
  ].join("\n") + "\n");
  await requireFree(port);
  await requireFree(port + 1);
  const env = { ...process.env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk,
    ANDROID_USER_HOME: home, ANDROID_EMULATOR_HOME: home, ANDROID_AVD_HOME: avds, TEMP: home, TMP: home };
  const child = spawn(join(sdk, "emulator/emulator.exe"), [
    "-avd", name, "-port", String(port), "-no-window", "-no-snapshot", "-no-audio",
    "-no-metrics", "-no-boot-anim", "-cores", "4", "-gpu", "swiftshader_indirect", "-feature", "-Wifi", "-feature", "-VirtioWifi",
    "-dns-server", "127.0.0.1", "-http-proxy", "http://127.0.0.1:1", "-qemu", "-net", "none", "-pidfile", pidFile,
  ], {
    env,
    windowsHide: true, stdio: ["ignore", "ignore", "inherit"],
  });
  const closed = new Promise(resolve => child.once("close", resolve));
  child.on("error", () => {});
  const invoke = (args, input) => execFileSync(join(sdk, "platform-tools/adb.exe"), ["-s", serial, ...args], {
    env, input, timeout: 30_000, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const read = (...args) => invoke(args).toString().trim();
  const ownsEmulator = () => read("emu", "avd", "name").split("\n", 1)[0].trim() === name;
  const adb = (...args) => { assert.ok(ownsEmulator()); return read(...args); };
  async function stopOwnedQemu() {
    const pid = (await readFile(pidFile, "utf8").catch(() => "")).trim();
    if (!/^[1-9]\d*$/.test(pid)) return;
    const command = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'
if ($p.Name -like 'qemu-system-*.exe' -and $p.CommandLine.Contains('${name}')) {
    & taskkill.exe /PID ${pid} /T /F
    exit $LASTEXITCODE
}`;
    execFileSync(join(env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { timeout: 15_000, windowsHide: true, stdio: "ignore" });
  }
  let verified = false;
  try {
    for (let attempt = 0; attempt < 180; attempt++) {
      try { verified = ownsEmulator(); } catch {}
      if (verified) break;
      if (!child.pid || (child.exitCode !== null && child.exitCode !== 0)) {
        throw new Error("Disposable emulator launch failed");
      }
      await delay(1000);
    }
    assert.ok(verified, "Expected the disposable AVD at " + serial);
    for (let attempt = 0; attempt < 300; attempt++) {
      // The console can identify the AVD before the guest ADB transport is ready.
      try {
        if (adb("shell", "getprop", "sys.boot_completed") === "1") break;
      } catch {}
      await delay(1000);
    }
    assert.equal(adb("shell", "getprop", "sys.boot_completed"), "1");
    assert.equal(adb("shell", "getprop", "ro.build.version.sdk"), "36");
    assert.equal(adb("shell", "getprop", "ro.product.cpu.abi"), "x86_64");
    adb("shell", "cmd", "connectivity", "airplane-mode", "enable");
    adb("shell", "svc", "wifi", "disable");
    assert.equal(adb("shell", "settings", "get", "global", "airplane_mode_on"), "1");
    assert.equal(adb("shell", "settings", "get", "global", "wifi_on"), "0");
    assert.match(adb("shell", "dumpsys", "connectivity"), /Active default network: (?:none|null)/);
    await action(adb, (args, input) => {
      assert.ok(ownsEmulator());
      return invoke(args, input);
    });
  } finally {
    if (verified) {
      try { adb("emu", "kill"); } catch {}
    }
    if (!await Promise.race([closed.then(() => true), delay(15_000, false, { ref: false })])) {
      child.kill();
      assert.ok(await Promise.race([closed.then(() => true), delay(15_000, false, { ref: false })]),
        "Disposable emulator process did not exit");
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await requireFree(port);
        await requireFree(port + 1);
        break;
      } catch (error) {
        if (attempt === 20) await stopOwnedQemu();
        if (attempt === 30) throw error;
        await delay(500);
      }
    }
  }
}
