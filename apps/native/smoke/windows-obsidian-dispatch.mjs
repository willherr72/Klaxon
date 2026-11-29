import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";

// Build native-development assets first. Build the observer with the generated
// TAURI_CONFIG and the same CARGO_TARGET_DIR as package-development.mjs:
// cargo build --offline --locked --manifest-path apps/native/src-tauri/Cargo.toml
//   --features custom-protocol,p0-local-provider --example windows_note_dispatch
const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const exe = resolve("apps/native/src-tauri/target/windows-development/cargo/debug/examples/windows_note_dispatch.exe");

async function waitForOutput(capture, line) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (Buffer.concat(capture.stdout).toString().split(/\r?\n/).includes(line)) return;
    await delay(100);
  }
  const events = Buffer.concat(capture.stdout).toString().split(/\r?\n/).filter(s => /^(NAVIGATION|INTERCEPTED) /.test(s));
  throw new Error("Missing WebView2 observation " + line + " (events " + JSON.stringify(events) + ")");
}

test("the Windows planner hands the mapped note to the validated native opener", {
  skip: process.platform !== "win32", timeout: 150_000,
}, async () => {
  await access(exe);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const username = "note-" + randomUUID(), password = randomBytes(24).toString("base64url");
    const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password });
    const client = new ConvexHttpClient(url, { logger: false });
    const session = await client.mutation("auth:signInWithUsernamePassword", { username, password });
    assert.equal(session.tokens.userId, owner);
    client.setAuth(session.tokens.accessToken);
    const temp = await realpath(tmpdir());
    const root = await mkdtemp(join(temp, "klaxon-windows-note-"));
    try {
      const workspaceId = (await client.mutation("workspaces:ensurePersonal", {}))._id;
      const publicId = randomUUID(), title = "Synthetic linked note";
      await client.mutation("tasks:apply", { workspaceId, operationId: randomUUID(),
        command: { kind: "task.create", publicId, title, status: "inbox" } });
      const taskArgs = { workspaceId, publicId };
      const original = await client.query("tasks:get", taskArgs);
      const vault = "Fixture Wörk", note = "Projet/État #25% 📝.md";
      const portable = "obsidian://open?vault=Shop&file=" + encodeURIComponent(note);
      const expected = "obsidian://klaxon-open?vault=" + encodeURIComponent(vault) + "&file=" + encodeURIComponent(note);
      await client.mutation("links:apply", { workspaceId, taskId: original._id, operationId: randomUUID(),
        command: { kind: "link.add", publicId: randomUUID(), url: portable } });
      const links = () => client.query("links:list", { workspaceId, taskId: original._id, paginationOpts: { numItems: 5, cursor: null } });
      const priorLinks = (await links()).page;
      const runName = "klaxon-p0-session-" + randomBytes(3).toString("hex");
      await mkdir(join(root, runName));
      const profile = join(root, "WebView2"), capture = { runName, stdout: [], hosts: new Set(), browsers: new Set() };
      const env = { TEMP: root, TMP: root, APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local"),
        KLAXON_P0_LOCAL_OWNER_ID: owner, KLAXON_P0_LOCAL_USER: username, KLAXON_P0_LOCAL_PASSWORD: password };
      await withWindowsHost(exe, profile, async page => {
        page.setDefaultTimeout(15_000);
        // Only the observer executable announces this after the cancelling event handler is installed.
        await waitForOutput(capture, "EXTERNAL LAUNCH INTERCEPTION READY");
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await page.getByRole("link", { name: "Inbox", exact: true }).click();
        await page.getByRole("link", { name: title, exact: true }).click();
        await page.getByRole("button", { name: "Map vault on this device" }).click();
        await page.getByRole("textbox", { name: "Local vault name or ID" }).fill(vault);
        await page.getByRole("button", { name: "Save vault mapping" }).click();
        const open = page.getByRole("button", { name: "Open in Obsidian" });
        const originalUrl = page.url();
        await open.click();
        await waitForOutput(capture, "HANDOFF 1 " + expected);
        const error = page.getByText("Could not open Obsidian.", { exact: false });
        await error.waitFor();
        await open.press("Enter");
        await waitForOutput(capture, "HANDOFF 2 " + expected);
        await error.waitFor({ state: "hidden" });
        // Contrast the handoff with WebView2's existing origin-only navigation guard.
        await page.evaluate(uri => {
          const anchor = globalThis.document.createElement("a");
          anchor.href = uri;
          anchor.textContent = "Test navigation guard";
          globalThis.document.body.prepend(anchor);
        }, expected);
        await page.getByRole("link", { name: "Test navigation guard" }).click({ noWaitAfter: true });
        await waitForOutput(capture, "NAVIGATION cancelled=true " + expected);
        const output = Buffer.concat(capture.stdout).toString();
        assert.equal((output.match(/^HANDOFF /gm) || []).length, 2);
        assert.doesNotMatch(output, /^INTERCEPTED /m);
        assert.equal(page.url(), originalUrl);
        assert.equal(await page.getByRole("textbox", { name: "Title", exact: true }).inputValue(), title);
        assert.deepEqual(await client.query("tasks:get", taskArgs), original);
        assert.deepEqual((await links()).page, priorLinks);
      }, capture, env);
    } finally {
      await client.mutation("auth:signOut", { refreshToken: session.tokens.refreshToken });
      assert.equal(await realpath(root), root);
      assert.equal(dirname(root), temp);
      assert.match(basename(root), /^klaxon-windows-note-[a-z0-9]+$/i);
      await rm(root, { recursive: true, maxRetries: 12, retryDelay: 250 });
    }
  });
});
