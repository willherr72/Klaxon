import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference as ref } from "convex/server";
import { withLocalProvider } from "./provider.local.mjs";

function keyPair() {
  const pair = createECDH("prime256v1");
  const publicKey = pair.generateKeys().toString("base64url");
  const privateKey = Buffer.alloc(32);
  const scalar = pair.getPrivateKey();
  scalar.copy(privateKey, 32 - scalar.length);
  return { publicKey, privateKey: privateKey.toString("base64url") };
}

// Report only known error codes. Raw provider errors can contain fixture inputs.
async function call(label, request, expectedError) {
  let result;
  let errorCode;
  try {
    result = await request();
  } catch (error) {
    const code = error?.data?.code;
    errorCode = ["INVALID_SUBSCRIPTION", "DELIVERY_UNAVAILABLE", "SUBSCRIPTION_IN_USE",
      "DELIVERY_NOT_ENABLED", "REVISION_CONFLICT"].includes(code) ? code : "unclassified provider error";
  }
  assert.equal(errorCode, expectedError, label);
  return result;
}

export async function withPushOwner(check, port = 3298, options = {}) {
  await withLocalProvider(async ({ url, adminKey, exportSnapshot }) => {
    const vapid = keyPair();
    const variables = {
      ENABLED: "true",
      STORAGE_KEY: randomBytes(32).toString("base64url"),
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: "mailto:fixture@example.invalid",
    };
    const configure = (values, destination = url, destinationKey = adminKey) => call("set fixture environment", async () => {
      if (new URL(destination).hostname !== "127.0.0.1") throw new Error("Expected a loopback fixture");
      const response = await fetch(new URL("/api/update_environment_variables", destination), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: { Authorization: "Convex " + destinationKey, "Content-Type": "application/json" },
        body: JSON.stringify({ changes: Object.entries(values).map(([name, value]) =>
          ({ name: "KLAXON_WEB_PUSH_" + name, value })) }),
      });
      assert.ok(response.ok);
    });
    await configure(variables);

    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const anonymous = new ConvexHttpClient(url, { logger: false });
    const credentials = { username: "push-" + randomUUID(), password: randomBytes(24).toString("base64url") };
    const userId = await call("enroll user", () => admin.function("auth:enrollWithUsernamePassword", undefined, credentials));
    const session = await call("sign in", () => anonymous.mutation(ref("auth:signInWithUsernamePassword"), credentials));
    assert.ok(session.status === "complete");
    let tokens = session.tokens;
    const client = new ConvexHttpClient(url, { auth: tokens.accessToken, logger: false });
    async function refresh() {
      const rotated = await call("refresh owner session", () => anonymous.mutation(ref("auth:refreshSession"),
        { refreshToken: tokens.refreshToken }));
      assert.ok(rotated.kind === "rotated" && rotated.tokens.userId === userId);
      tokens = rotated.tokens;
      client.setAuth(tokens.accessToken);
    }
    const mutate = (name, args, expectedError) => call(name, () => client.mutation(ref(name), args), expectedError);
    try {
      const workspace = await mutate("workspaces:ensurePersonal", {});
      const scope = { workspaceId: workspace._id };
      const device = { ...scope, deviceId: randomUUID() };
      const change = expectedRevision => ({ expectedRevision, operationId: randomUUID() });
      const status = () => call("delivery status", () => client.query(ref("delivery:status"), device));
      const request = { ...device, ...change(0), permission: "granted", subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/fixture-" + randomUUID(),
        keys: { p256dh: keyPair().publicKey, auth: randomBytes(16).toString("base64url") },
      } };
      await check({ userId, scope, device, status, mutate, change, request, admin, client, configure,
        publicKey: vapid.publicKey, credentials, url, refresh, exportSnapshot,
        restoreConfiguration: (destination, key) => configure(variables, destination, key) });
    } finally {
      await call("sign out", () => anonymous.mutation(ref("auth:signOut"), { refreshToken: tokens.refreshToken }));
    }
  }, port, options);
}
