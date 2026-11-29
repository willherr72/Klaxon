import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { withLoopbackRelay } from "../../../spikes/p0/native/local-provider/relay.mjs";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const exe = resolve("apps/native/src-tauri/target/windows-development/cargo/debug/klaxon-v2-development.exe");
const title = "Synthetic Windows reconnect task";
const draft = "Unsaved Windows reconnect edit";

async function exercise(page, relay, readTask, revokeWindowsSession) {
  page.setDefaultTimeout(30_000);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("link", { name: "Inbox", exact: true }).click();
  const row = page.getByRole("link", { name: title, exact: true });
  const publicId = await row.getAttribute("data-task-link");
  const before = await readTask(publicId);
  assert.equal(before.title, title);
  assert.equal(before.revision, 1);
  const stamp = page.locator("p.list-message time[datetime]");
  const confirmed = await stamp.getAttribute("datetime");
  assert.ok(Number.isFinite(Date.parse(confirmed)));
  await page.getByRole("button", { name: "Edit " + title, exact: true }).click();
  const editor = page.getByLabel("Task title", { exact: true });
  await editor.fill(draft);
  const save = page.getByRole("button", { name: "Save", exact: true });
  assert.ok(await save.isEnabled());

  relay.disconnect();
  assert.ok(relay.evidence().connectionsCut > 0);
  const offline = page.getByText("Offline. Task changes are paused.", { exact: true });
  await offline.waitFor();
  assert.ok(await row.isVisible());
  assert.equal(await stamp.getAttribute("datetime"), confirmed);
  assert.ok(await editor.isDisabled());
  assert.ok(await save.isDisabled());

  // Observe the rendered form through reconnection, including intermediate renders before denial.
  const monitor = await page.evaluateHandle(() => {
    const controls = 'form.edit input:enabled, form.edit button.primary:enabled, button[data-task-id]:enabled, #new-title:enabled';
    let editable = false;
    const sample = () => { editable ||= Boolean(document.querySelector(controls)); };
    sample();
    const observer = new MutationObserver(sample);
    observer.observe(document.body, { attributes: true, childList: true, subtree: true });
    return () => { sample(); observer.disconnect(); return editable; };
  });
  await revokeWindowsSession();
  assert.ok(await offline.isVisible());
  assert.ok(await row.isVisible());
  assert.equal(await stamp.getAttribute("datetime"), confirmed);
  assert.ok(await save.isDisabled());
  // Deliver a real pointer click to the disabled Save button while the revoked session is offline.
  await save.scrollIntoViewIfNeeded();
  const box = await save.boundingBox();
  assert.ok(box);
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  assert.ok(await save.evaluate((button, { x, y }) => button.contains(document.elementFromPoint(x, y)), point));
  await page.mouse.click(point.x, point.y);
  assert.equal(await editor.inputValue(), draft);

  relay.restore();
  await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  await page.getByRole("alert").filter({ hasText: /session/i }).waitFor();
  assert.ok(relay.evidence().connectionsAfterRestore > 0);
  assert.equal(await monitor.evaluate(finish => finish()), false, "The revoked session rendered an enabled task control");
  await monitor.dispose();
  assert.equal(await row.count(), 0);
  assert.equal(await stamp.count(), 0);
  assert.equal(await editor.count(), 0);
  assert.equal(await save.count(), 0);
  assert.deepEqual(await readTask(publicId), before);
}

test("Windows Development clears a warm Inbox and blocks its pending edit after offline session revocation",
  { timeout: 240_000 }, async () => {
    await access(exe);
    const temp = await realpath(tmpdir());
    const root = await mkdtemp(join(temp, "klaxon-windows-revocation-"));
    try {
      const runName = "klaxon-p0-session-" + randomBytes(3).toString("hex");
      await mkdir(join(root, runName));
      const capture = { runName, hosts: new Set(), browsers: new Set() };
      await withLocalProvider(async ({ url, adminKey }) => {
        assert.equal(url, "http://127.0.0.1:3230");
        const admin = new ConvexHttpClient(url, { logger: false });
        admin.setAdminAuth(adminKey);
        const username = "windows-reconnect-" + randomUUID();
        const password = randomBytes(24).toString("base64url");
        const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password });
        const listSessions = () => admin.function("public:listSessions", "auth", { userId: owner });
        const control = new ConvexHttpClient(url, { logger: false });
        const login = await control.mutation("auth:signInWithUsernamePassword", { username, password });
        assert.ok(login.status === "complete" && login.tokens.userId === owner);
        control.setAuth(login.tokens.accessToken);
        try {
          const sessions = await listSessions();
          assert.equal(sessions.length, 1);
          const controlId = sessions[0].sessionId;
          const revokeWindowsSession = async () => {
            const active = await listSessions();
            assert.equal(active.length, 2);
            assert.ok(active.some(s => s.sessionId === controlId));
            const sessionIds = active.filter(s => s.sessionId !== controlId).map(s => s.sessionId);
            assert.deepEqual(await admin.function("public:revokeSessions", "auth", { sessionIds }), sessionIds);
            assert.deepEqual((await listSessions()).map(s => s.sessionId), [controlId]);
          };
          const workspaceId = (await control.mutation("workspaces:ensurePersonal", {}))._id;
          const publicId = randomUUID();
          await control.mutation("tasks:apply", { workspaceId, operationId: randomUUID(),
            command: { kind: "task.create", publicId, title, status: "inbox" } });
          const readTask = id => {
            assert.equal(id, publicId);
            return control.query("tasks:get", { workspaceId, publicId });
          };
          await withLoopbackRelay(3230, relay => withWindowsHost(exe, join(root, "WebView2"),
            page => exercise(page, relay, readTask, revokeWindowsSession), capture, {
              TEMP: root, TMP: root, APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local"),
              KLAXON_P0_LOCAL_OWNER_ID: owner, KLAXON_P0_LOCAL_USER: username, KLAXON_P0_LOCAL_PASSWORD: password,
            }, [], { plannerRelayPort: relay.port }));
          assert.equal(capture.hosts.size, 1);
          assert.equal(capture.browsers.size, 1);
        } finally {
          await control.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
        }
        assert.equal((await listSessions()).length, 0);
      });
    } finally {
      const path = await realpath(root);
      assert.equal(path, root);
      assert.equal(dirname(path), temp);
      assert.match(basename(path), /^klaxon-windows-revocation-[a-z0-9]+$/i);
      await rm(path, { recursive: true, maxRetries: 12, retryDelay: 250 });
      await assert.rejects(access(root), { code: "ENOENT" });
    }
  });
