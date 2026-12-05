import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { withLoopbackRelay } from "../../../spikes/p0/native/local-provider/relay.mjs";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { assertCommitted, savedRows, withholdCaptureAck } from "./offline-capture-fixture.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const exe = fileURLToPath(new URL("../src-tauri/target/windows-development/cargo/debug/klaxon-v2-development.exe", import.meta.url));
const upgrade = process.argv.includes("--upgrade");
const body = "現場記録".repeat(8192); // Full editor length, 96 KiB before JSON framing.
const button = (page, name) => page.getByRole("button", { name, exact: true });
const pending = page => page.getByText("Pending thought on this device.", { exact: true });
const sync = page => button(page, "Sync pending thought");
const field = page => page.getByRole("textbox", { name: "New thought", exact: true });

async function inspectBinary(path) {
  const bytes = await readFile(path);
  const pe = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.readUInt32LE(pe), 0x4550);
  assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, "Expected Windows x64");
  assert.equal(bytes.readUInt16LE(pe + 24), 0x20b);
  assert.equal(bytes.readBigUInt64LE(pe + 24 + 112 + 4 * 8), 0n, "Expected an unsigned fixture");
  const info = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "(Get-Item -LiteralPath $env:KLAXON_FIXTURE_EXE).VersionInfo | Select-Object ProductName,ProductVersion | ConvertTo-Json -Compress"],
  { env: { ...process.env, KLAXON_FIXTURE_EXE: path }, windowsHide: true, encoding: "utf8" }));
  assert.equal(info.ProductName, "Klaxon v2 Development");
  return { version: info.ProductVersion, hash: createHash("sha256").update(bytes).digest("hex") };
}

async function buildReplacement() {
  const native = fileURLToPath(new URL("../", import.meta.url));
  const target = join(native, "src-tauri/target/windows-development");
  const before = await inspectBinary(exe);
  assert.match(before.version, /^\d+\.\d+\.\d+$/);
  const [major, minor, patch] = before.version.split(".");
  const version = [major, minor, Number(patch) + 1].join(".");
  // Keep the ordinary Development executable available at its original build path.
  // Both versions run under its original filename inside the disposable profile fixture.
  const mainBinaryName = "klaxon-v2-development-capture-upgrade";
  execFileSync(process.execPath, [join(native, "node_modules/@tauri-apps/cli/tauri.js"), "build", "--ci", "--debug",
    "--no-bundle", "--config", join(target, "tauri.conf.json"), "--config", JSON.stringify({ version, mainBinaryName }),
    "--features", "p0-local-provider", "--", "--locked", "--offline"], { cwd: native, windowsHide: true, stdio: "inherit",
    env: { ...process.env, CARGO_TARGET_DIR: join(target, "cargo"), CARGO_NET_OFFLINE: "true", npm_config_offline: "true",
      RUSTUP_AUTO_INSTALL: "0", KLAXON_WINDOWS_DEVELOPMENT_ORIGIN: "http://127.0.0.1:3230" } });
  const replacement = join(dirname(exe), mainBinaryName + ".exe");
  const after = await inspectBinary(replacement);
  assert.equal(after.version, version);
  assert.notEqual(before.hash, after.hash);
  return { before, after, replacement };
}

function readPending(page, scope) {
  return page.evaluate(scope => window.__TAURI_INTERNALS__.invoke("windows_pending_capture_read", { scope }), scope);
}

async function openCapture(page) {
  await page.getByRole("link", { name: "Thoughts", exact: true }).click();
  await field(page).waitFor();
}

async function observeReplay(page) {
  const [socket] = await Promise.all([
    page.waitForEvent("websocket", { predicate: socket => new URL(socket.url()).origin === "ws://127.0.0.1:3230" }),
    page.reload(),
  ]);
  const attempts = [];
  const receipts = [];
  socket.on("framesent", ({ payload }) => {
    const message = JSON.parse(payload);
    if (message.type === "Mutation" && message.udfPath === "captures:apply") {
      attempts.push({ id: message.requestId, args: message.args[0] });
    }
  });
  socket.on("framereceived", ({ payload }) => {
    const message = JSON.parse(payload);
    if (message.type === "MutationResponse" && attempts.some(attempt => attempt.id === message.requestId)) {
      receipts.push({ success: message.success, result: message.result });
    }
  });
  return { attempts, receipts };
}

async function exercise({ control, scope, other, profile, host, env, credentials, recordFile, pair, t }) {
  const executable = pair ? join(dirname(profile), basename(exe)) : exe;
  if (pair) {
    await copyFile(exe, executable);
    assert.deepEqual(await inspectBinary(executable), pair.before);
  }
  const launch = (action, overrides = {}, options) => withWindowsHost(executable, profile, async page => {
    page.setDefaultTimeout(20_000);
    await action(page);
  }, host, { ...env, ...overrides }, [], options);
  const empty = { captures: [], creates: [] };
  let record;
  await withLoopbackRelay(3230, relay => launch(async page => {
    await button(page, "Sign in").click();
    await openCapture(page);
    await field(page).and(page.locator(":enabled:not([readonly])")).waitFor();
    await button(page, "Save thought").waitFor();
    relay.disconnect();
    assert.ok(relay.evidence().connectionsCut > 0);
    const save = button(page, "Save on this device");
    await save.waitFor();
    await field(page).fill("Synthetic note to keep off the server");
    await save.click();
    await pending(page).waitFor();
    await button(page, "Discard pending thought").click();
    await button(page, "Keep pending thought").click();
    assert.equal((await readPending(page, scope)).body, "Synthetic note to keep off the server");
    await button(page, "Discard pending thought").click();
    await button(page, "Confirm discard").click();
    await page.getByText("Pending thought discarded.", { exact: true }).waitFor();
    assert.equal(await readPending(page, scope), null);
    assert.deepEqual(await savedRows(control, scope.workspaceId), empty);
    await field(page).fill(body);
    await save.click();
    await pending(page).waitFor();
    assert.ok(!(await sync(page).isVisible()) || await sync(page).isDisabled());
    record = await readPending(page, scope);
    assert.equal(record.body, body);
    for (const id of [record.publicId, record.operationId]) assert.match(id, /^[a-z0-9-]+$/i);
    assert.deepEqual(await savedRows(control, scope.workspaceId), empty);
  }, credentials, { plannerRelayPort: relay.port }));

  const sealed = await readFile(recordFile);
  assert.ok(sealed.length > 0);
  for (const value of [body, record.publicId, record.operationId]) {
    for (const encoding of ["utf8", "utf16le"]) assert.ok(!sealed.includes(Buffer.from(value, encoding)));
  }

  let eventId;
  let committed;
  const command = { workspaceId: scope.workspaceId, operationId: record.operationId,
    command: { kind: "capture.create", publicId: record.publicId, body } };
  await launch(async page => {
    // Opening an unknown link or a second owned workspace must not expose this device record.
    await page.getByRole("link", { name: "Thoughts", exact: true }).waitFor();
    const address = new URL(page.url());
    address.hash = "#/capture";
    address.searchParams.set("workspace", randomUUID());
    await page.goto(address.href);
    await page.getByText("Could not open the selected workspace.", { exact: true }).waitFor();
    assert.equal(await pending(page).count(), 0);
    assert.equal(await sync(page).count(), 0);
    assert.ok(!(await page.locator("body").innerText()).includes(body));

    address.searchParams.set("workspace", other.workspacePublicId);
    await page.goto(address.href);
    await page.getByText("Workspace ID " + other.workspacePublicId, { exact: true }).waitFor();
    await field(page).and(page.locator(":enabled:not([readonly])")).waitFor();
    assert.equal(await readPending(page, { userId: scope.userId, ...other }), null);
    assert.equal(await field(page).inputValue(), "");
    assert.equal(await pending(page).count(), 0);
    assert.equal(await sync(page).count(), 0);
    assert.ok(!(await page.locator("body").innerText()).includes(body));
    assert.deepEqual(await savedRows(control, other.workspaceId), empty);

    const ack = await withholdCaptureAck(page);
    address.searchParams.set("workspace", scope.workspacePublicId);
    await page.goto(address.href);
    await page.getByText("Workspace ID " + scope.workspacePublicId, { exact: true }).waitFor();
    await pending(page).waitFor();
    await page.getByText(body, { exact: true }).waitFor();
    assert.deepEqual(await savedRows(control, scope.workspaceId), empty);
    await sync(page).click();
    const sent = await Promise.race([ack.promise, delay(20_000, null, { ref: false })]);
    assert.deepEqual(sent, command);
    eventId = await assertCommitted(control, scope, record);
    assert.ok(eventId);
    committed = await savedRows(control, scope.workspaceId);
    assert.deepEqual(await readFile(recordFile), sealed);
  });

  // The original host and WebView2 have exited while the successful response was withheld.
  if (pair) {
    assert.deepEqual(await readFile(recordFile), sealed);
    await copyFile(pair.replacement, executable);
    assert.deepEqual(await inspectBinary(executable), pair.after);
    assert.deepEqual(await readFile(recordFile), sealed);
    t.diagnostic("Same-path unsigned x64 replacement " + pair.before.version + " " + pair.before.hash +
      " -> " + pair.after.version + " " + pair.after.hash);
  }
  await launch(async page => {
    const replay = pair && await observeReplay(page);
    await openCapture(page);
    await pending(page).waitFor();
    assert.deepEqual(await readPending(page, scope), record);
    await page.getByText(body, { exact: true }).waitFor();
    await sync(page).click();
    await page.getByText("Capture synced.", { exact: true }).waitFor();
    if (replay) {
      assert.deepEqual(replay.attempts.map(attempt => attempt.args), [command]);
      assert.deepEqual(replay.receipts, [{ success: true, result: { workspacePublicId: scope.workspacePublicId,
        targetPublicId: record.publicId, revision: 1, activityEventId: eventId } }]);
    }
    assert.equal(await pending(page).count(), 0);
    assert.equal(await assertCommitted(control, scope, record), eventId);
    assert.deepEqual(await savedRows(control, scope.workspaceId), committed);
    assert.deepEqual(await savedRows(control, other.workspaceId), empty);
    await assert.rejects(access(recordFile), { code: "ENOENT" });
    await button(page, "Sign out").click();
    await button(page, "Sign in").waitFor();
  });
  assert.equal(host.hosts.size, 3);
  assert.equal(host.browsers.size, 3);
  if (pair) t.diagnostic("Replayed operation " + record.operationId + " for capture " + record.publicId +
    " on original row " + committed.captures[0]._id + " and Activity event " + eventId + ". Pending slot cleared.");
}

test(upgrade ? "Windows replays a committed but unacknowledged capture after replacing the executable" :
  "Windows persists an offline capture and replays an unacknowledged create once in its original workspace",
  { timeout: upgrade ? 1_200_000 : 300_000 }, async t => {
    await access(exe);
    const pair = upgrade ? await buildReplacement() : undefined;
    await withLocalProvider(async ({ url, adminKey }) => {
      assert.equal(url, "http://127.0.0.1:3230");
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const username = "offline-capture-" + randomUUID();
      const password = randomBytes(24).toString("base64url");
      const userId = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password });
      const control = new ConvexHttpClient(url, { logger: false });
      const login = await control.mutation("auth:signInWithUsernamePassword", { username, password });
      assert.ok(login.status === "complete" && login.tokens.userId === userId);
      control.setAuth(login.tokens.accessToken);
      const temp = await realpath(tmpdir());
      const root = await mkdtemp(join(temp, "klaxon-offline-capture-"));
      try {
        const { _id: workspaceId, publicId: workspacePublicId } = await control.mutation("workspaces:ensurePersonal", {});
        const { archive } = await control.query("backups:exportWorkspace", { workspaceId });
        const other = await control.mutation("backups:restoreWorkspace", { archive, operationId: randomUUID() });
        assert.notEqual(workspaceId, other.workspaceId);
        const runName = "klaxon-p0-session-" + randomBytes(3).toString("hex");
        const slot = join(root, runName);
        await mkdir(slot);
        await exercise({ control, scope: { userId, workspaceId, workspacePublicId }, other, profile: join(root, "WebView2"),
          host: { runName, hosts: new Set(), browsers: new Set() },
          env: { TEMP: root, TMP: root, APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local"),
            KLAXON_P0_LOCAL_OWNER_ID: userId, KLAXON_P0_LOCAL_USER: undefined, KLAXON_P0_LOCAL_PASSWORD: undefined },
          credentials: { KLAXON_P0_LOCAL_USER: username, KLAXON_P0_LOCAL_PASSWORD: password },
          recordFile: join(slot, "pending-capture.bin"), pair, t });
      } finally {
        try {
          await control.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
        } finally {
          assert.equal(await realpath(root), root);
          assert.equal(dirname(root), temp);
          assert.match(basename(root), /^klaxon-offline-capture-[a-z0-9]+$/i);
          await rm(root, { recursive: true, maxRetries: 12, retryDelay: 250 });
        }
      }
    });
  });
