import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { withWebViewForward } from "../../../spikes/p0/native/smoke.mjs";
import { withAndroidFixture } from "../../../spikes/p0/native/android-install.mjs";
import { appId } from "../package-android-development.mjs";
import { serial } from "./android-emulator.mjs";

const { chromium } = createRequire(new URL("../../web/package.json", import.meta.url))("playwright-core");

export async function observePlannerCommands(page, names) {
  // Tauri serializes each Android IPC envelope. Count only the requested command
  // names and forward the original envelope, without reading its arguments.
  const probe = await page.evaluateHandle(commands => {
    const counts = Object.fromEntries(commands.map(name => [name, 0]));
    const stringify = JSON.stringify;
    JSON.stringify = function (value, ...args) {
      if (value && typeof value.callback === "number" && typeof value.error === "number" &&
        Object.hasOwn(counts, value.cmd)) counts[value.cmd]++;
      return stringify.call(this, value, ...args);
    };
    return { counts, restore: () => { JSON.stringify = stringify; } };
  }, names);
  return {
    read: () => probe.evaluate(({ counts }) => ({ ...counts })),
    async close() {
      try { await probe.evaluate(observer => observer.restore()); }
      finally { await probe.dispose(); }
    },
  };
}

export async function withPlannerRoute(adb, action, hostPort = 3230) {
  const route = "tcp:3230";
  const destination = "tcp:" + hostPort;
  const mappings = () => adb("reverse", "--list").split(/\r?\n/)
    .map(line => line.trim().split(/\s+/)).filter(([, source]) => source === route);
  const requireOwned = () => assert.deepEqual(mappings().map(row => row.slice(1)), [[route, destination]]);
  function remove() {
    requireOwned();
    adb("reverse", "--remove", route);
    assert.equal(mappings().length, 0);
  }
  const bind = () => adb("reverse", "--no-rebind", route, destination);
  assert.equal(mappings().length, 0);
  bind();
  try {
    requireOwned();
    function restore() {
      bind();
      requireOwned();
    }
    return await action({ remove, restore });
  } finally {
    const routes = mappings();
    if (routes.length === 1 && routes[0][2] === destination) remove();
    assert.equal(mappings().length, 0);
    assert.ok(!adb("forward", "--list").split(/\r?\n/).some(line => line.startsWith(serial + " ")));
  }
}

export function providePlannerSignIn(bytes, account) {
  const input = Buffer.from(JSON.stringify(account));
  try {
    bytes(["shell", "-T", "run-as", appId, "sh", "-c",
      "'umask 077; cat > cache/p0-local-input.json'"], input);
  } finally {
    input.fill(0);
  }
}

export async function withPlannerInstall(adb, bytes, apk, account, action) {
  return withAndroidFixture(adb, apk, appId, async () => {
    providePlannerSignIn(bytes, account);
    return action();
  });
}

async function foregroundTarget(endpoint) {
  const deadline = Date.now() + 60_000;
  do {
    const targets = await fetch(endpoint + "/json/list", { redirect: "error", signal: AbortSignal.timeout(1500) })
      .then(response => response.json()).catch(() => []);
    const foreground = targets.filter(target => {
      if (target.type !== "page" || !URL.canParse(target.url)) return false;
      const url = new URL(target.url);
      if (url.origin !== "http://tauri.localhost" || url.pathname !== "/" || !url.hash.startsWith("#/")) return false;
      // Android may retain a second planner WebView that is detached from the Activity.
      const view = JSON.parse(target.description || "{}");
      return view.attached === true && view.visible === true;
    });
    if (foreground.length === 1) return foreground[0].id;
    await delay(300);
  } while (Date.now() < deadline);
  throw Error("Expected one visible planner WebView attached to the Android Activity");
}

export async function withForegroundPlanner(adb, action) {
  adb("shell", "am", "start", "-W", "--user", "0", "-n", appId + "/.MainActivity");
  return withAttachedPlanner(adb, appId, page => action(page));
}

export async function withAttachedPlanner(adb, packageName, action) {
  const pid = adb("shell", "pidof", packageName);
  assert.match(pid, /^\d+$/);
  return withWebViewForward(adb, serial, "localabstract:webview_devtools_remote_" + pid, async port => {
    const endpoint = "http://127.0.0.1:" + port;
    const id = await foregroundTarget(endpoint);
    const browser = await chromium.connectOverCDP("ws://127.0.0.1:" + port + "/devtools/browser",
      { noDefaults: true, timeout: 15_000 });
    try {
      for (const page of browser.contexts().flatMap(context => context.pages())) {
        const session = await page.context().newCDPSession(page);
        let targetInfo;
        try { ({ targetInfo } = await session.send("Target.getTargetInfo")); }
        finally { await session.detach(); }
        if (targetInfo.targetId !== id) continue;
        return await action(page, () => foregroundTarget(endpoint).then(current => current === id));
      }
      throw Error("The attached planner WebView was missing from the package debugger");
    } finally {
      await browser.close();
    }
  });
}
