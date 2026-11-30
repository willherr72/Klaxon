import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";
import { hostedProviderConnections } from "../../../spikes/p0/build-policy.mjs";
import { verifyAssets } from "../asset-manifest.mjs";

// This fixture uses an empty profile and never submits credentials or opens a remote connection.
const slug = "offline-proof-v2";
const origin = `https://${slug}.convex.cloud`;
const output = fileURLToPath(new URL(`../src-tauri/target/windows-development-pinned/${slug}/`, import.meta.url));

test("pinned Windows package enforces its compiled origin with runtime overrides present", { timeout: 120_000 }, async () => {
  await verifyAssets(join(output, "dist"), join(output, "asset-manifest.json"));
  const config = JSON.parse(await readFile(join(output, "tauri.conf.json"), "utf8"));
  assert.equal(config.identifier, "dev.klaxon.v2.development." + slug);
  const connections = "connect-src " + hostedProviderConnections(origin);
  assert.ok(config.app.security.csp.split("; ").includes(connections));
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klaxon-pin-smoke-"));
  try {
    const hostile = "https://other-offline-proof.convex.cloud";
    const env = { TEMP: root, TMP: root, APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local"),
      KLAXON_WINDOWS_DEVELOPMENT_ORIGIN: hostile, KLAXON_PUBLIC_DEV_ORIGIN: hostile, KLAXON_P0_HOSTED_ORIGIN: hostile,
      KLAXON_NATIVE_FIXTURE_ORIGIN: hostile };
    for (const key of ["KLAXON_P0_SESSION_RUN", "KLAXON_P0_LOCAL_OWNER_ID", "KLAXON_P0_LOCAL_USER", "KLAXON_P0_LOCAL_PASSWORD"]) {
      env[key] = undefined;
    }
    const webview = join(root, "WebView2");
    for (const dir of [webview, env.APPDATA, env.LOCALAPPDATA]) await mkdir(dir);
    await withWindowsHost(join(output, "cargo/debug/klaxon-v2-development.exe"), webview, async page => {
      page.setDefaultTimeout(10_000);
      const response = await page.reload();
      const csp = await response.headerValue("content-security-policy");
      assert.ok(csp.split(";").map(value => value.trim()).includes(connections), csp);
      await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
      await page.getByText(`Use a Development account enrolled on ${origin}.`, { exact: true }).waitFor();
      const settings = await page.evaluate(hostile => {
        const key = "__KLAXON_NATIVE_DEVELOPMENT__";
        const initial = window[key];
        return { origin: initial.origin, android: initial.androidLoopback, interactive: initial.interactiveSignIn,
          changedOrigin: Reflect.set(initial, "origin", hostile), swapped: Reflect.set(window, key, { origin: hostile }) };
      }, hostile);
      assert.deepEqual(settings, { origin, android: false, interactive: true, changedOrigin: false, swapped: false });
      assert.equal(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("local_provider_origin")), origin);
    }, { hosts: new Set(), browsers: new Set() }, env);
  } finally {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^klaxon-pin-smoke-[a-z0-9]+$/i);
    await rm(root, { recursive: true, maxRetries: 12, retryDelay: 250 });
  }
});
