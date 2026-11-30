import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";

const run = promisify(execFile);
const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const exe = resolve("apps/native/src-tauri/target/windows-development/cargo/debug/klaxon-v2-development.exe");

test("Windows forwards warm task arguments to the running Development planner", { timeout: 240_000 }, async () => {
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const username = "warm-link-" + randomUUID();
    const password = randomBytes(24).toString("base64url");
    const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password });
    const control = new ConvexHttpClient(url, { logger: false });
    const login = await control.mutation("auth:signInWithUsernamePassword", { username, password });
    assert.ok(login.status === "complete" && login.tokens.userId === owner);
    control.setAuth(login.tokens.accessToken);
    const temp = await realpath(tmpdir());
    const root = await mkdtemp(join(temp, "klaxon-warm-link-"));
    try {
      const workspace = await control.mutation("workspaces:ensurePersonal", {});
      const workspaceId = workspace._id;
      const tasks = ["First warm link", "Second warm link"].map(title => ({ title, publicId: randomUUID() }));
      for (const task of tasks) {
        await control.mutation("tasks:apply", { workspaceId, operationId: randomUUID(),
          command: { kind: "task.create", ...task, status: "inbox" } });
      }
      const readRows = () => control.query("tasks:list", { workspaceId, filter: { kind: "status", status: "inbox" },
        paginationOpts: { numItems: 10, cursor: null } });
      const before = (await readRows()).page;
      assert.equal(before.length, 2);
      const runName = "klaxon-p0-session-" + randomBytes(3).toString("hex");
      await mkdir(join(root, runName));
      const profile = join(root, "WebView2");
      const capture = { runName, hosts: new Set(), browsers: new Set() };
      const env = { TEMP: root, TMP: root, APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local"),
        KLAXON_P0_LOCAL_OWNER_ID: owner, KLAXON_P0_SESSION_RUN: runName, WEBVIEW2_USER_DATA_FOLDER: profile };
      await withWindowsHost(exe, profile, async page => {
        page.setDefaultTimeout(15_000);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await page.getByRole("link", { name: "Tasks", exact: true }).click();
        await page.getByRole("link", { name: tasks[0].title, exact: true }).waitFor();
        const uri = (id, workspacePublicId = workspace.publicId) => `klaxon-dev://task/${workspacePublicId}/${id}`;
        // A concurrent fixture must still create its own window and use its own session slot.
        const otherRun = "klaxon-p0-session-" + randomBytes(3).toString("hex");
        await mkdir(join(root, otherRun));
        await withWindowsHost(exe, join(root, "OtherWebView2"), async otherPage => {
          await otherPage.getByRole("button", { name: "Sign in", exact: true }).waitFor();
          assert.equal(new URL(page.url()).hash, "#/inbox");
        }, { ...capture, runName: otherRun }, { ...env, KLAXON_P0_LOCAL_USER: undefined, KLAXON_P0_LOCAL_PASSWORD: undefined },
        [uri(tasks[1].publicId)]);

        async function launch(uri) {
          // Observe delivery on this document, including cases where its route must stay put.
          const delivery = await page.evaluateHandle(() => {
            const state = { uri: null };
            window.addEventListener("klaxon-windows-task-link", event => { state.uri = event.detail; }, { once: true });
            return state;
          });
          try {
            await run(exe, [uri], { timeout: 10_000, windowsHide: true, env: { ...process.env, ...env,
              KLAXON_P0_LOCAL_USER: undefined, KLAXON_P0_LOCAL_PASSWORD: undefined,
              WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=0 --remote-debugging-address=127.0.0.1" } });
            await page.waitForFunction(({ delivery, uri }) => delivery.uri === uri, { delivery, uri });
          } finally {
            await delivery.dispose();
          }
        }
        const title = page.getByRole("textbox", { name: "Title", exact: true });
        await launch(uri(tasks[0].publicId));
        await page.waitForURL("**/#/tasks/" + tasks[0].publicId);
        assert.equal(await title.inputValue(), tasks[0].title);
        const originalUrl = page.url();
        for (const invalid of [uri(tasks[1].publicId, randomUUID()), uri(tasks[1].publicId) + "/extra"]) {
          await launch(invalid);
          assert.equal(page.url(), originalUrl);
          assert.equal(await title.inputValue(), tasks[0].title);
        }
        await title.fill("Keep this unsaved title");
        await launch(uri(tasks[1].publicId));
        await page.getByRole("alert").filter({ hasText: "Save or discard your draft" }).waitFor();
        assert.equal(page.url(), originalUrl);
        assert.equal(await title.inputValue(), "Keep this unsaved title");
        await page.getByRole("button", { name: "Close task", exact: true }).click();
        await page.getByRole("button", { name: "Discard and close", exact: true }).click();
        await page.waitForURL("**/#/inbox");
        await launch(uri(tasks[1].publicId));
        await page.waitForURL("**/#/tasks/" + tasks[1].publicId);
        assert.equal(await title.inputValue(), tasks[1].title);
        assert.deepEqual((await readRows()).page, before);
      }, capture, { ...env, KLAXON_P0_LOCAL_USER: username, KLAXON_P0_LOCAL_PASSWORD: password });
    } finally {
      await control.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
      assert.equal(await realpath(root), root);
      assert.equal(dirname(root), temp);
      assert.match(basename(root), /^klaxon-warm-link-[a-z0-9]+$/i);
      await rm(root, { recursive: true, maxRetries: 12, retryDelay: 250 });
    }
  });
});
