import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { withAndroidActivity, withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";
import { appId, packageAndroidDevelopment } from "../package-android-development.mjs";
import { serial, withEmulator } from "./android-emulator.mjs";
import { withPlannerInstall, withPlannerRoute } from "./android-planner-fixture.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const title = "Synthetic Windows handoff";
const edited = "Synthetic Android revision";

async function createOnWindows(exe, root, { owner, username, password }) {
  const runName = "klaxon-p0-session-" + randomBytes(3).toString("hex");
  await mkdir(join(root, runName));
  // withWindowsHost returns only after the identified app has exited and its WebView2 children are gone.
  return withWindowsHost(exe, join(root, "WebView2"), async page => {
    page.setDefaultTimeout(15_000);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByRole("link", { name: "Inbox", exact: true }).click();
    await page.getByLabel("New task title").fill(title);
    await page.getByRole("button", { name: "Add task", exact: true }).click();
    await page.getByText("Task added.", { exact: true }).waitFor();
    const id = await page.getByRole("link", { name: title, exact: true }).getAttribute("data-task-link");
    assert.match(id, /^[0-9a-f-]{36}$/);
    return id;
  }, { runName, hosts: new Set(), browsers: new Set() }, {
    TEMP: root, TMP: root, APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local"),
    KLAXON_P0_LOCAL_OWNER_ID: owner, KLAXON_P0_LOCAL_USER: username, KLAXON_P0_LOCAL_PASSWORD: password,
  });
}

async function readFromControl(url, { owner, username, password }, publicId) {
  const client = new ConvexHttpClient(url, { logger: false });
  const login = await client.mutation("auth:signInWithUsernamePassword", { username, password });
  assert.ok(login.status === "complete" && login.tokens.userId === owner, "Expected the synthetic control session");
  client.setAuth(login.tokens.accessToken);
  try {
    const workspaces = await client.query("workspaces:list", { paginationOpts: { cursor: null, numItems: 2 } });
    assert.equal(workspaces.page.length, 1);
    const workspace = workspaces.page[0];
    const task = await client.query("tasks:get", { workspaceId: workspace._id, publicId });
    assert.equal(task?.publicId, publicId);
    return { workspaceId: workspace.publicId, rowId: task._id, title: task.title, revision: task.revision };
  } finally {
    await client.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
  }
}

async function editOnAndroid(adb, bytes, apk, account, taskId) {
  await withPlannerInstall(adb, bytes, apk, account, async () => {
    await withAndroidActivity(adb, serial, appId, async page => {
      page.setDefaultTimeout(20_000);
      await page.getByRole("button", { name: "Sign in", exact: true }).click({ timeout: 60_000 });
      await page.getByRole("link", { name: "Inbox", exact: true }).click();
      const link = page.getByRole("link", { name: title, exact: true });
      assert.equal(await link.getAttribute("data-task-link"), taskId);
      await link.click();
      await page.waitForURL("**/#/tasks/" + taskId);
      const editor = page.getByRole("textbox", { name: "Title", exact: true });
      assert.equal(await editor.inputValue(), title);
      await editor.fill(edited);
      await page.getByRole("button", { name: "Save task", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "Task saved." }).waitFor();
    }, { primaryUser: true, routedPlanner: true });
  });
}

test("Android edits the Windows-created task after the Windows Development process exits", { timeout: 900_000 }, async t => {
  const exe = resolve("apps/native/src-tauri/target/windows-development/cargo/debug/klaxon-v2-development.exe");
  const java = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
  assert.ok(java, "Set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17");
  const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
  await access(exe);
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klaxon-native-handoff-"));
  try {
    await withLocalProvider(async ({ url, adminKey }) => {
      assert.equal(url, "http://127.0.0.1:3230");
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const username = "handoff-" + randomUUID();
      const password = randomBytes(24).toString("base64url");
      const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password })
        .catch(() => { throw new Error("Synthetic enrollment failed"); });
      const account = { username, password, owner };
      const taskId = await createOnWindows(exe, root, account);
      const before = await readFromControl(url, account, taskId);
      assert.equal(before.title, title);
      assert.equal(before.revision, 1);

      const apk = await packageAndroidDevelopment(root, owner, sdk, java);
      await withEmulator(root, sdk, (adb, bytes) =>
        withPlannerRoute(adb, () => editOnAndroid(adb, bytes, apk, account, taskId)));
      const after = await readFromControl(url, account, taskId);
      assert.deepEqual(after, { ...before, title: edited, revision: before.revision + 1 });
      t.diagnostic(`Task ${taskId}: "${before.title}" (revision ${before.revision}) → "${after.title}" (revision ${after.revision})`);
    });
  } finally {
    const path = await realpath(root);
    assert.equal(dirname(path), temp);
    assert.match(basename(path), /^klaxon-native-handoff-[a-z0-9]+$/i);
    await rm(path, { recursive: true, maxRetries: 12, retryDelay: 250 });
  }
});
