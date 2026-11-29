import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { ConvexHttpClient } from "convex/browser";
import { generateVAPIDKeys } from "web-push";
import { withLocalProvider } from "./provider.local.mjs";

test("Node sender configuration follows settings installed and withdrawn between invocations", { timeout: 180_000 }, async () => {
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const inspect = () => admin.function("offlineDeliveryConfig:inspect", undefined, {});
    async function configure(settings) {
      const changes = Object.entries(settings).map(([key, value]) => ({ name: "KLAXON_WEB_PUSH_" + key, value }));
      const response = await fetch(new URL("/api/update_environment_variables", url), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { Authorization: "Convex " + adminKey, "Content-Type": "application/json" },
        body: JSON.stringify({ changes }),
      });
      assert.ok(response.ok, "configure disposable backend");
    }
    assert.deepEqual(await inspect(), { enabledHere: false, available: false });
    const vapid = generateVAPIDKeys();
    const storageKey = randomBytes(32).toString("base64url");
    await configure({ ENABLED: "true", STORAGE_KEY: storageKey, VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: "mailto:fixture@example.invalid" });
    assert.deepEqual(await inspect(), { enabledHere: true, available: true });
    await configure({ STORAGE_KEY: null });
    assert.deepEqual(await inspect(), { enabledHere: true, available: false });
    await configure({ STORAGE_KEY: storageKey });
    assert.deepEqual(await inspect(), { enabledHere: true, available: true });
    await configure({ ENABLED: "false" });
    assert.deepEqual(await inspect(), { enabledHere: false, available: false });
  }, 3430, { deliveryConfigurationFixture: true });
});
