import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";

const run = promisify(execFile);
const requireWeb = createRequire(new URL("../../web/package.json", import.meta.url));
const { ConvexHttpClient } = requireWeb("convex/browser");
const { WebSocket, WebSocketServer } = requireWeb("ws");
const exe = fileURLToPath(new URL("../src-tauri/target/windows-development/cargo/debug/klaxon-v2-development.exe", import.meta.url));
const quickCapture = ["--quick-capture"];

async function withHeldWorkspace(action) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  const held = Promise.withResolvers();
  const released = Promise.withResolvers();
  server.on("connection", (downstream, request) => {
    if (!/^\/api\/[\d.]+\/sync$/.test(request.url)) return downstream.terminate();
    const upstream = new WebSocket("ws://127.0.0.1:3230" + request.url);
    downstream.pause();
    upstream.once("open", () => downstream.resume());
    upstream.on("message", data => downstream.send(data, { binary: false }));
    upstream.on("error", () => downstream.terminate());
    upstream.once("close", () => downstream.terminate());
    downstream.on("error", () => upstream.terminate());
    downstream.once("close", () => upstream.terminate());

    // Forward the real SDK frames in order. Suspend only after the authenticated
    // planner has requested its personal workspace, before the provider can answer.
    let next = Promise.resolve();
    downstream.on("message", data => {
      if (data.includes('"workspaces:ensurePersonal"')) {
        const message = JSON.parse(data);
        if (message.type === "Mutation" && message.udfPath === "workspaces:ensurePersonal") {
          held.resolve(true);
          next = next.then(() => released.promise);
        }
      }
      next = next.then(() => { if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: false }); });
    });
  });
  await once(server, "listening");
  try {
    return await action(server.address().port, held.promise, released.resolve);
  } finally {
    released.resolve();
    for (const client of server.clients) client.terminate();
    await new Promise(resolve => server.close(resolve));
  }
}

async function activateRunningHost(page, env) {
  const delivery = await page.evaluateHandle(() => {
    const marker = { delivered: false };
    window.addEventListener("klaxon-windows-quick-capture", () => { marker.delivered = true; }, { once: true });
    return marker;
  });
  try {
    await run(exe, quickCapture, { windowsHide: true, timeout: 10_000, env: { ...process.env, ...env } });
    await page.waitForFunction(marker => marker.delivered, delivery);
  } finally {
    await delivery.dispose();
  }
}

test("Windows quick capture opens a focused draft and preserves current edits across process activations", { timeout: 300_000 }, async () => {
  await access(exe);
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const username = "quick-capture-" + randomUUID();
    const password = randomBytes(24).toString("base64url");
    const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password });
    const control = new ConvexHttpClient(url, { logger: false });
    const login = await control.mutation("auth:signInWithUsernamePassword", { username, password });
    assert.ok(login.status === "complete" && login.tokens.userId === owner);
    control.setAuth(login.tokens.accessToken);
    const temp = await realpath(tmpdir());
    const root = await mkdtemp(join(temp, "klaxon-quick-capture-"));
    try {
      const { _id: workspaceId } = await control.mutation("workspaces:ensurePersonal", {});
      const task = { publicId: randomUUID(), title: "Synthetic quick capture task" };
      await control.mutation("tasks:apply", { workspaceId, operationId: randomUUID(),
        command: { kind: "task.create", ...task, status: "inbox" } });
      const readTask = () => control.query("tasks:get", { workspaceId, publicId: task.publicId });
      const originalTask = await readTask();
      const captureBodies = async () => {
        const rows = await control.query("captures:list", { workspaceId, paginationOpts: { numItems: 10, cursor: null } });
        assert.ok(rows.isDone);
        return rows.page.map(row => row.body);
      };
      const runName = "klaxon-p0-session-" + randomBytes(3).toString("hex");
      await mkdir(join(root, runName));
      const profile = join(root, "WebView2");
      const host = { runName, hosts: new Set(), browsers: new Set() };
      const env = { TEMP: root, TMP: root, APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local"),
        WEBVIEW2_USER_DATA_FOLDER: profile, KLAXON_P0_SESSION_RUN: runName, KLAXON_P0_LOCAL_OWNER_ID: owner,
        KLAXON_P0_LOCAL_USER: undefined, KLAXON_P0_LOCAL_PASSWORD: undefined };
      const loginEnv = { ...env, KLAXON_P0_LOCAL_USER: username, KLAXON_P0_LOCAL_PASSWORD: password };
      async function signInToToday(page) {
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await page.getByRole("button", { name: task.title, exact: true }).waitFor();
        assert.equal(new URL(page.url()).hash, "#/today");
        assert.equal(await page.getByLabel("Capture text").count(), 0);
      }
      // A cold activation with no native session must expire before explicit sign-in.
      await withWindowsHost(exe, profile, async page => {
        page.setDefaultTimeout(15_000);
        await signInToToday(page);
        assert.deepEqual(await captureBodies(), []);
      }, host, loginEnv, quickCapture);

      // Send two second-process activations during this host's initial automatic resume.
      await withHeldWorkspace((plannerRelayPort, held, release) => withWindowsHost(exe, profile, async page => {
        page.setDefaultTimeout(15_000);
        assert.ok(await Promise.race([held, delay(15_000, false, { ref: false })]), "Initial workspace mutation never arrived");
        await page.getByText("Loading workspace…", { exact: true }).waitFor();
        await activateRunningHost(page, env);
        await activateRunningHost(page, env);
        assert.equal(await page.getByRole("textbox", { name: "Capture text" }).count(), 0);
        release();
        const input = page.getByRole("textbox", { name: "Capture text" });
        await input.and(page.locator(":focus")).waitFor();
        assert.equal(await input.inputValue(), "");
        const cdp = await page.context().newCDPSession(page);
        try {
          const { entries } = await cdp.send("Page.getNavigationHistory");
          assert.equal(entries.filter(entry => new URL(entry.url).hash === "#/capture").length, 1);
        } finally {
          await cdp.detach();
        }
        assert.deepEqual(await captureBodies(), []);
      }, host, env, [], { plannerRelayPort }));

      const body = "Unsubmitted fixture capture\nwith a second line.";
      // Relaunch the same protected session, without supplying sign-in credentials.
      await withWindowsHost(exe, profile, async page => {
        page.setDefaultTimeout(15_000);
        const input = page.getByRole("textbox", { name: "Capture text" });
        const focused = input.and(page.locator(":focus"));
        const save = page.getByRole("button", { name: "Save capture", exact: true });
        await focused.waitFor();
        assert.equal(new URL(page.url()).hash, "#/capture");
        assert.equal(await input.inputValue(), "");
        await input.fill(body);
        await save.focus();
        await activateRunningHost(page, env);
        await focused.waitFor();
        assert.equal(await input.inputValue(), body);
        assert.deepEqual(await captureBodies(), []);
        await save.click();
        await page.getByText("Capture saved.", { exact: true }).waitFor();
        assert.deepEqual(await captureBodies(), [body]);

        await page.getByRole("link", { name: "Inbox", exact: true }).click();
        await page.getByRole("link", { name: task.title, exact: true }).click();
        const title = page.getByRole("textbox", { name: "Title", exact: true });
        await title.fill("Unsaved task title");
        await activateRunningHost(page, env);
        await page.getByRole("alert").filter({ hasText: "Save or discard your draft" }).waitFor();
        assert.equal(new URL(page.url()).hash, "#/tasks/" + task.publicId);
        assert.equal(await title.inputValue(), "Unsaved task title");
        assert.deepEqual(await readTask(), originalTask);
        await page.getByRole("button", { name: "Close task", exact: true }).click();
        await page.getByRole("button", { name: "Discard and close", exact: true }).click();
        await page.waitForURL("**/#/inbox");
        await activateRunningHost(page, env);
        await focused.waitFor();
        assert.equal(new URL(page.url()).hash, "#/capture");
        assert.equal(await input.inputValue(), "");
        assert.deepEqual(await captureBodies(), [body]);
        await page.getByRole("button", { name: "Sign out", exact: true }).click();
        await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
      }, host, env, quickCapture);

      // Deliver a warm activation to a fully mounted sign-in screen.
      await withWindowsHost(exe, profile, async page => {
        page.setDefaultTimeout(15_000);
        await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
        await activateRunningHost(page, env);
        await signInToToday(page);
        assert.deepEqual(await captureBodies(), [body]);
        await page.getByRole("button", { name: "Sign out", exact: true }).click();
        await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
      }, host, loginEnv);
    } finally {
      try {
        await control.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
      } finally {
        assert.equal(await realpath(root), root);
        assert.equal(dirname(root), temp);
        assert.match(basename(root), /^klaxon-quick-capture-[a-z0-9]+$/i);
        await rm(root, { recursive: true, maxRetries: 12, retryDelay: 250 });
      }
    }
  });
});
