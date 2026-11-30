import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";

assert.equal(process.platform, "win32");
const here = dirname(fileURLToPath(import.meta.url));
const exe = join(here, "../../target/debug/examples/windows_restore.exe");
await stat(exe);
const bundle = await build({
  configFile: false,
  root: here,
  publicDir: false,
  plugins: [svelte()],
  build: { write: false, lib: { entry: join(here, "settings.js"), formats: ["iife"], name: "SettingsFixture" } },
});
const component = bundle[0].output.find(asset => asset.type === "chunk").code;
const styles = bundle[0].output.find(asset => asset.fileName.endsWith(".css"))?.source;

const id = randomUUID();
const root = join(await realpath(tmpdir()), id);
const roaming = join(root, "AppData", "Roaming");
const local = join(root, "AppData", "Local");
const live = join(roaming, "dev.klaxon.restore-fixture");
const profile = join(root, "webview");
const temporary = join(root, "Temp");
const capture = { hosts: new Set(), browsers: new Set(), stderr: [] };
const env = {
  KLAXON_RESTORE_FIXTURE: root, USERPROFILE: root, APPDATA: roaming, LOCALAPPDATA: local,
  TMP: temporary, TEMP: temporary,
};

async function readLiveSource() {
  const files = ["klaxon.db", "klaxon.db-wal", "klaxon-iroh-secret.bin"];
  return Promise.all(files.map(async name => {
    try {
      return await readFile(join(live, name));
    } catch (error) {
      if (name === "klaxon.db-wal" && error.code === "ENOENT") return null;
      throw error;
    }
  }));
}

async function verifyPair(dir, label, keyByte) {
  const db = new DatabaseSync(join(dir, "klaxon.db"), { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT title FROM reminders WHERE silent=1 ORDER BY id").all().map(r => r.title),
      [label + " task"]);
    assert.deepEqual(db.prepare("SELECT body FROM thoughts ORDER BY id").all().map(r => r.body),
      [label + " capture"]);
  } finally {
    db.close();
  }
  assert.deepEqual(await readFile(join(dir, "klaxon-iroh-secret.bin")), Buffer.alloc(32, keyByte));
}

await mkdir(root);
try {
  await writeFile(join(root, "fixture-id"), id, { flag: "wx" });
  for (const dir of [roaming, local, profile, temporary]) await mkdir(dir, { recursive: true });
  const staging = join(live, "restore-staging");
  await withWindowsHost(exe, profile, async page => {
    await page.locator("#settings").waitFor({ state: "attached" });
    if (styles) await page.addStyleTag({ content: styles });
    await page.evaluate(component);
    await page.getByRole("button", { name: /System/ }).click();
    const beforeExport = await readLiveSource();
    await page.getByRole("button", { name: "Export backup…" }).click();
    const first = page.getByPlaceholder("Passphrase (min 8 characters)");
    const repeat = page.getByPlaceholder("Repeat passphrase");
    const save = page.getByRole("button", { name: "Encrypt & Save" });
    await first.fill("short");
    await repeat.fill("short");
    assert.equal(await save.isDisabled(), true);
    await first.fill("synthetic export fixture");
    await repeat.fill("different fixture input");
    assert.equal(await save.isDisabled(), true);
    await repeat.fill("synthetic export fixture");
    assert.equal(await save.isEnabled(), true);
    // The native Save dialog shares the Windows account's shell history.
    await page.locator(".backup-panel").getByRole("button", { name: "Cancel" }).click();
    await first.waitFor({ state: "detached" });
    assert.deepEqual(await readLiveSource(), beforeExport);
    await verifyPair(live, "original", 1);
    await page.getByRole("button", { name: "Restore backup…" }).click();
    const password = page.getByPlaceholder("Backup passphrase");
    const submit = page.getByRole("button", { name: "Stage Restore" });
    await password.fill("incorrect fixture input");
    await submit.click();
    await page.getByText(/wrong passphrase, or the file is damaged/).waitFor();
    await assert.rejects(stat(staging), { code: "ENOENT" });
    await verifyPair(live, "original", 1);
    await password.fill("restore fixture passphrase");
    await submit.click();
    await page.getByText("Backup from Windows fixture · 1970-01-01 00:00 staged. Restart Klaxon to finish restoring.").waitFor();
    await password.waitFor({ state: "detached" });
    assert.equal(await readFile(join(staging, "READY"), "utf8"), "2");
    await verifyPair(staging, "restored", 2);
    await verifyPair(live, "original", 1);
  }, capture, env, ["prepare"]);
  await withWindowsHost(exe, profile, async page => {
    await page.locator("#settings").waitFor({ state: "attached" });
    await verifyPair(live, "restored", 2);
    await verifyPair(join(live, "restore-undo"), "original", 1);
    await assert.rejects(stat(staging), { code: "ENOENT" });
    console.log("WebView2", await page.evaluate(() => navigator.userAgent));
  }, capture, env, ["restart"]);
  assert.equal(capture.hosts.size, 2);
  assert.equal(capture.browsers.size, 2);
} catch (error) {
  console.error(Buffer.concat(capture.stderr).toString());
  throw error;
} finally {
  assert.equal(await readFile(join(root, "fixture-id"), "utf8"), id);
  assert.equal(await realpath(root), root);
  await rm(root, { recursive: true, maxRetries: 10, retryDelay: 300 });
  await assert.rejects(stat(root), { code: "ENOENT" });
}
console.log("Passed export passphrase confirmation and cancellation. Passed restore passphrase retry, native staging, restart, restored task, capture, identity and undo using the fixture archive. Both hosts exited and scratch data was removed.");
