import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { parseArgs } from "node:util";
import { withInstalledObsidianNotes } from "../../obsidian/android-notes.mjs";
import { recipient, verifyNoteDelivery, withNoteReceiver } from "./android-note-receiver.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { appId, packageAndroidDevelopment } from "../package-android-development.mjs";
import { withEmulator } from "./android-emulator.mjs";
import { withForegroundPlanner, withPlannerInstall, withPlannerRoute } from "./android-planner-fixture.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../backend/package.json", import.meta.url))("convex/browser");
const { values } = parseArgs({ options: { "installed-obsidian": { type: "boolean" } } });
const installedObsidian = values["installed-obsidian"];
const referenceUrl = path => "obsidian://open?vault=Portable&file=" + encodeURIComponent(path);
const openButton = page => page.getByRole("button", { name: "Open in Obsidian", exact: true });

async function openMappedDetail(page, title, deviceVault, publicId) {
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("link", { name: "Tasks", exact: true }).first().click();
  await page.getByRole("link", { name: title, exact: true }).first().click();
  await page.waitForURL("**/#/tasks/" + publicId);
  await page.getByRole("button", { name: "Map vault on this device" }).click();
  await page.getByLabel("Local vault name or ID").fill(deviceVault);
  await page.getByRole("button", { name: "Save vault mapping" }).click();
  await openButton(page).waitFor();
}

async function verifyReceiver(page, { adb, sdk, jdk, root }, deviceVault, notePath) {
  const opener = openButton(page);
  const detailUrl = page.url();
  assert.equal(adb("shell", "pm", "list", "packages", recipient), "");
  await opener.click();
  await page.getByRole("alert").filter({ hasText: "Could not open Obsidian." }).waitFor();
  await withNoteReceiver(root, sdk, jdk, adb, async () => {
    await opener.click({ noWaitAfter: true });
    await verifyNoteDelivery(adb, deviceVault, notePath);
    assert.equal(page.url(), detailUrl);
  });
}

async function verifyInstalledNote(adb, host, title, publicId) {
  const detailRoute = "#/tasks/" + publicId;
  await withForegroundPlanner(adb, async page => {
    await openMappedDetail(page, title, host.vault, publicId);
    await openButton(page).click({ noWaitAfter: true });
    await host.assertSourceVisible();
  });
  await host.renameSourceAndOpenControl();
  await withForegroundPlanner(adb, async page => {
    assert.equal(new URL(page.url()).hash, detailRoute);
    await openButton(page).click({ noWaitAfter: true });
    await host.assertMissingVisible();
  });
  await withForegroundPlanner(adb, async page => {
    assert.equal(new URL(page.url()).hash, detailRoute);
    await page.getByRole("button", { name: "Edit link " + referenceUrl(host.source), exact: true }).click();
    assert.equal(await page.getByLabel("Vault alias", { exact: true }).inputValue(), "Portable");
    const path = page.getByLabel("Note path", { exact: true });
    assert.equal(await path.inputValue(), host.source);
    await path.fill(host.renamed);
    await page.getByRole("button", { name: "Save link", exact: true }).click();
    await page.getByText("Link saved.", { exact: true }).waitFor();
    await page.getByText(host.renamed, { exact: true }).waitFor();
    await openButton(page).click({ noWaitAfter: true });
    await host.assertRenamedVisible();
    assert.equal(new URL(page.url()).hash, detailRoute);
  });
}

async function verifyHandoff({ t, url, credentials, owner, apk, adb, bytes, root, sdk, jdk }, host) {
  const client = new ConvexHttpClient(url, { logger: false });
  const authenticate = async () => {
    client.clearAuth();
    const { tokens } = await client.mutation("auth:signInWithUsernamePassword", credentials);
    client.setAuth(tokens.accessToken);
    return tokens.refreshToken;
  };
  const refresh = await authenticate();
  const { _id: workspaceId } = await client.mutation("workspaces:ensurePersonal", {});
  const publicId = randomUUID(), title = "Synthetic Android note opener";
  const notePath = host?.source ?? "Plans/Café #50%.md";
  await client.mutation("tasks:apply", { workspaceId, operationId: randomUUID(), command: { kind: "task.create", publicId, title } });
  const task = await client.query("tasks:get", { workspaceId, publicId });
  const linkArgs = { workspaceId, taskId: task._id };
  await client.mutation("links:apply", { ...linkArgs, operationId: randomUUID(), command: {
    kind: "link.add", publicId: randomUUID(), url: referenceUrl(notePath),
  } });
  const queryLinks = async () => (await client.query("links:list", { ...linkArgs, paginationOpts: { cursor: null, numItems: 3 } })).page;
  const links = await queryLinks();
  assert.equal(links.length, 1);
  await client.mutation("auth:signOut", { refreshToken: refresh });
  await withPlannerRoute(adb, () => withPlannerInstall(adb, bytes, apk, { ...credentials, owner }, () => {
    if (host) return verifyInstalledNote(adb, host, title, publicId);
    return withForegroundPlanner(adb, async page => {
      const deviceVault = "Device Démo";
      await openMappedDetail(page, title, deviceVault, publicId);
      await verifyReceiver(page, { adb, sdk, jdk, root }, deviceVault, notePath);
    });
  }));
  const witness = await authenticate();
  assert.deepEqual(await client.query("tasks:get", { workspaceId, publicId }), task);
  assert.deepEqual(await queryLinks(), host
    ? [{ ...links[0], canonicalUrl: referenceUrl(host.renamed), revision: links[0].revision + 1 }]
    : links);
  await client.mutation("auth:signOut", { refreshToken: witness });
  if (host) t.diagnostic(`Task ${publicId} remained at revision ${task.revision}. The mapped source and repaired path both opened with "${host.targetBody}" in ${host.vault}. The stale path showed the missing-note notice over Control. The same portable link advanced by one revision.`);
}

const scenario = installedObsidian
  ? "packaged Android planner opens and repairs a mapped note in installed Obsidian"
  : "packaged Android planner dispatches the exact mapped note on the owner's click";
test(scenario, { timeout: 1_200_000 }, async t => {
  const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
  const jdk = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
  assert.ok(jdk, "Set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17");
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "p5note-"));
  try {
    await withLocalProvider(async ({ url, adminKey }) => {
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const credentials = { username: "p5-note-" + randomUUID(), password: randomBytes(24).toString("base64url") };
      const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
      const apk = await packageAndroidDevelopment(root, owner, sdk, jdk);
      await withEmulator(root, sdk, async (adb, bytes) => {
        const run = host => verifyHandoff({ t, url, credentials, owner, apk, adb, bytes, root, sdk, jdk }, host);
        if (installedObsidian) await withInstalledObsidianNotes(root, adb, run);
        else await run();
        assert.equal(adb("shell", "pm", "list", "packages", recipient), "");
        assert.equal(adb("shell", "pm", "list", "packages", appId), "");
      });
    });
  } finally {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^p5note-[a-z0-9]+$/i);
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
  }
});
