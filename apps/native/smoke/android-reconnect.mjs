import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { withLoopbackRelay } from "../../../spikes/p0/native/local-provider/relay.mjs";
import { withAndroidActivity } from "../../../spikes/p0/native/smoke.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { appId, packageAndroidDevelopment } from "../package-android-development.mjs";
import { serial, withEmulator } from "./android-emulator.mjs";
import { withPlannerInstall, withPlannerRoute } from "./android-planner-fixture.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const original = "Synthetic Android reconnect task";
const revised = "Host edit during Android outage";
const finalTitle = "Android edit after reconnect";

async function exercise(page, pid, adb, route, relay, control) {
  page.setDefaultTimeout(60_000);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("link", { name: "Inbox", exact: true }).click();
  const newTask = page.getByLabel("New task title");
  await newTask.fill(original);
  await page.getByRole("button", { name: "Add task", exact: true }).click();
  const first = page.getByRole("link", { name: original, exact: true });
  const publicId = await first.getAttribute("data-task-link");
  assert.match(publicId, /^[0-9a-f-]{36}$/);
  const edit = page.locator('button[data-task-id="' + publicId + '"]');
  await edit.and(page.locator(":enabled")).waitFor();
  const stamp = page.locator("p.list-message time[datetime]");
  const confirmed = await stamp.getAttribute("datetime");
  assert.ok(Number.isFinite(Date.parse(confirmed)));
  const spaces = await control.query("workspaces:list", { paginationOpts: { cursor: null, numItems: 2 } });
  assert.equal(spaces.page.length, 1);
  const workspaceId = spaces.page[0]._id;
  const read = () => control.query("tasks:get", { workspaceId, publicId });
  const before = await read();
  assert.equal(before.title, original);
  assert.equal(before.revision, 1);

  route.remove();
  // Removing the listener prevents new ADB streams. Close the already accepted TCP stream too.
  relay.disconnect();
  assert.ok(relay.evidence().connectionsCut > 0);
  const offline = page.getByText("Offline. Task changes are paused.", { exact: true });
  await offline.waitFor();
  async function checkCachedRow() {
    assert.ok(await offline.isVisible());
    assert.ok(await first.isVisible());
    assert.equal(await first.getAttribute("data-task-link"), publicId);
    assert.equal(await stamp.getAttribute("datetime"), confirmed);
    assert.ok(await edit.isDisabled());
    assert.ok(await newTask.isDisabled());
  }
  await checkCachedRow();
  await control.mutation("tasks:apply", { workspaceId, operationId: randomUUID(),
    command: { kind: "task.update", publicId, expectedRevision: before.revision, patch: { title: revised } } });
  const during = await read();
  assert.equal(during._id, before._id);
  assert.equal(during.title, revised);
  assert.equal(during.revision, 2);
  await checkCachedRow();

  // Record every rendered state that enables this row, including a stale intermediate render.
  const observed = await page.evaluateHandle(({ publicId, confirmed }) => {
    const enabled = [];
    const sample = () => {
      if (!document.querySelector('button[data-task-id="' + publicId + '"]:enabled')) return;
      const link = document.querySelector('a[data-task-link="' + publicId + '"]');
      const at = document.querySelector("p.list-message time")?.dateTime;
      enabled.push({ title: link?.textContent.trim(), fresh: Date.parse(at) > Date.parse(confirmed) });
    };
    const observer = new MutationObserver(sample);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    return { enabled, observer, sample };
  }, { publicId, confirmed });
  relay.restore();
  route.restore();
  await edit.and(page.locator(":enabled")).waitFor();
  const enabled = await observed.evaluate(({ enabled, observer, sample }) => {
    observer.disconnect();
    sample();
    return enabled;
  });
  await observed.dispose();
  for (const state of enabled) assert.deepEqual(state, { title: revised, fresh: true });
  assert.ok(relay.evidence().connectionsAfterRestore > 0);
  assert.equal(adb("shell", "pidof", appId), pid);
  assert.equal(new URL(page.url()).hash, "#/inbox");
  assert.equal(await page.getByRole("link", { name: revised, exact: true }).getAttribute("data-task-link"), publicId);
  await edit.click();
  const editor = page.getByLabel("Task title", { exact: true });
  assert.equal(await editor.inputValue(), revised);
  await editor.fill(finalTitle);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await edit.and(page.locator(":enabled")).waitFor();
  assert.equal(await page.getByRole("link", { name: finalTitle, exact: true }).getAttribute("data-task-link"), publicId);
  const after = await read();
  assert.equal(after._id, before._id);
  assert.equal(after.revision, 3);
  assert.equal(after.title, finalTitle);
}

test("packaged Android Inbox retains a confirmed row through transport loss and gates editing on the revised row",
  { timeout: 900_000 }, async () => {
    const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
    const java = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
    assert.ok(java, "Set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17");
    const temp = await realpath(tmpdir());
    const root = await mkdtemp(join(temp, "klaxon-reconnect-"));
    try {
      await withLocalProvider(async ({ url, adminKey }) => {
        assert.equal(url, "http://127.0.0.1:3230");
        const admin = new ConvexHttpClient(url, { logger: false });
        admin.setAdminAuth(adminKey);
        const username = "reconnect-" + randomUUID();
        const password = randomBytes(24).toString("base64url");
        const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password });
        const apk = await packageAndroidDevelopment(root, owner, sdk, java);
        await withEmulator(root, sdk, (adb, bytes) => withLoopbackRelay(3230, relay =>
          withPlannerRoute(adb, route => withPlannerInstall(adb, bytes, apk, { username, password, owner }, async () => {
            const control = new ConvexHttpClient(url, { logger: false });
            const login = await control.mutation("auth:signInWithUsernamePassword", { username, password });
            assert.ok(login.status === "complete" && login.tokens.userId === owner);
            control.setAuth(login.tokens.accessToken);
            try {
              await withAndroidActivity(adb, serial, appId, (page, pid) => exercise(page, pid, adb, route, relay, control),
                { primaryUser: true, routedPlanner: true });
            } finally {
              await control.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
            }
          }), relay.port)));
      });
    } finally {
      const path = await realpath(root);
      assert.equal(dirname(path), temp);
      assert.match(basename(path), /^klaxon-reconnect-[a-z0-9]+$/i);
      await rm(path, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
    }
  });
