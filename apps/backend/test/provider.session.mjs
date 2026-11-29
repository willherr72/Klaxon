import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { withLocalProvider } from "./provider.local.mjs";

const enroll = "auth:enrollWithUsernamePassword";
const signIn = "auth:signInWithUsernamePassword";
const refresh = "auth:refreshSession";
const signOut = "auth:signOut";
const authenticated = "auth:isAuthenticated";
const ensurePersonal = "workspaces:ensurePersonal";
const listTasks = "tasks:list";

function clientFor(url, auth) {
  return new ConvexHttpClient(url, { auth, logger: false });
}

function account() {
  return {
    username: `p1-${randomBytes(12).toString("hex")}`,
    password: randomBytes(24).toString("base64url"),
  };
}

async function call(label, action) {
  try {
    return await action();
  } catch {
    throw new Error(`${label} failed`);
  }
}

async function denied(label, action, code) {
  let rejected = false;
  try {
    await action();
  } catch (error) {
    const data = error?.data;
    rejected = code === undefined || data === code || data?.error === code;
  }
  assert.ok(rejected, `${label} must be denied${code ? ` with ${code}` : ""}`);
}

function expectGrant(tokens, userId) {
  assert.ok(tokens?.userId === userId, "Grant belongs to the same user");
  const { accessToken, refreshToken, refreshTokenExpiresAt } = tokens;
  assert.ok(typeof accessToken === "string" && accessToken.length > 0, "Grant has an access token");
  assert.ok(typeof refreshToken === "string" && refreshToken.length > 0, "Grant has a refresh token");
  assert.ok(Number.isFinite(refreshTokenExpiresAt) && refreshTokenExpiresAt > Date.now(), "Grant has a future expiry");
  return tokens;
}

test("public signup and single-use account recovery on local Convex", { timeout: 240_000 }, async () => {
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = clientFor(url);
    admin.setAdminAuth(adminKey);
    const anonymous = clientFor(url);
    const mutate = (path, args) => anonymous.mutation(makeFunctionReference(path), args);
    const register = args => mutate("auth:registerAccount", args);
    const recover = args => mutate("auth:recoverAccount", args);
    const code = () => randomBytes(32).toString("hex");
    const owner = account();
    const original = { ...owner, recoveryCode: code() };
    const reset = { ...original, username: original.username.toUpperCase(), password: account().password, newRecoveryCode: code() };
    const operator = account();
    const operatorId = await admin.function(enroll, undefined, operator);
    assert.deepEqual(await register({ ...original, recoveryCode: "short" }), { status: "invalid" });
    assert.deepEqual(await register({ ...original, password: "short" }), { status: "invalid" });
    assert.deepEqual(await register({ ...original, username: operator.username }), { status: "unavailable" });
    assert.deepEqual(await recover({ ...reset, username: operator.username }), { status: "invalid" });
    const operatorLogin = await mutate(signIn, operator);
    assert.equal(operatorLogin.tokens.userId, operatorId);

    assert.deepEqual(await register(original), { status: "ok" });
    assert.deepEqual(await register({ ...original, username: reset.username, password: reset.password, recoveryCode: code() }),
      { status: "unavailable" });
    const first = await mutate(signIn, owner);
    const sessions = await admin.function("public:listSessions", "auth", { userId: first.tokens.userId });
    assert.equal(sessions.length, 1, "Only the explicit sign-in should have created a live session");
    const second = await mutate(signIn, owner);
    const oldSession = clientFor(url, first.tokens.accessToken);
    const workspace = await oldSession.mutation(makeFunctionReference(ensurePersonal), {});
    await denied("Public account cannot access operator enrollment", () =>
      oldSession.mutation(makeFunctionReference(enroll), account()));
    const operatorClient = clientFor(url, operatorLogin.tokens.accessToken);
    const otherWorkspace = await operatorClient.mutation(makeFunctionReference(ensurePersonal), {});
    await denied("Public account cannot read another owner's workspace", () =>
      oldSession.query(makeFunctionReference("workspaces:getOwned"), { publicId: otherWorkspace.publicId }), "WORKSPACE_UNAVAILABLE");

    for (const invalid of [{ recoveryCode: code() }, { newRecoveryCode: original.recoveryCode },
      { password: "short" }, { username: account().username }]) {
      assert.deepEqual(await recover({ ...reset, ...invalid }), { status: "invalid" });
    }
    assert.equal(await oldSession.query(makeFunctionReference(authenticated), {}), true);

    // Exhaust the expensive registration quota and try incorrect codes against
    // this exact username. Its saved recovery proof must still work immediately.
    let registration;
    for (let i = 0; i < 32 && registration?.status !== "rate_limited"; i++) {
      registration = await register({ ...original, username: " invalid username " });
    }
    assert.deepEqual(registration, { status: "rate_limited" });
    for (let i = 0; i < 32; i++) {
      assert.deepEqual(await recover({ ...reset, recoveryCode: code() }), { status: "invalid" });
    }
    assert.deepEqual(await recover(reset), { status: "ok" });
    assert.equal(await oldSession.query(makeFunctionReference(authenticated), {}), false);
    for (const grant of [first, second]) {
      assert.equal((await mutate(refresh, { refreshToken: grant.tokens.refreshToken })).kind, "noSession");
    }
    assert.equal((await mutate(signIn, owner)).status, "error");
    const recovered = await mutate(signIn, { username: owner.username, password: reset.password });
    assert.equal(recovered.tokens.userId, first.tokens.userId);
    const recoveredClient = clientFor(url, recovered.tokens.accessToken);
    assert.equal((await recoveredClient.mutation(makeFunctionReference(ensurePersonal), {}))._id, workspace._id);
    assert.deepEqual(await recover(reset), { status: "ok" });
    assert.equal(await recoveredClient.query(makeFunctionReference(authenticated), {}), true);
    assert.deepEqual(await recover({ ...reset, newRecoveryCode: code() }), { status: "invalid" });
    assert.deepEqual(await recover({ ...reset, password: account().password }), { status: "invalid" });
    const contenders = [code(), code()].map(newRecoveryCode => ({ ...reset, recoveryCode: reset.newRecoveryCode, newRecoveryCode }));
    const raced = await Promise.all(contenders.map(request => clientFor(url).mutation(makeFunctionReference("auth:recoverAccount"), request)));
    assert.deepEqual(raced.map(result => result.status).sort(), ["invalid", "ok"]);
    assert.deepEqual(await recover(reset), { status: "invalid" });
    assert.equal(await operatorClient.query(makeFunctionReference(authenticated), {}), true);

    let currentCode = contenders[raced.findIndex(result => result.status === "ok")].newRecoveryCode;
    let ownLimit;
    for (let i = 0; i < 8 && ownLimit?.status !== "rate_limited"; i++) {
      const newRecoveryCode = code();
      ownLimit = await recover({ ...reset, recoveryCode: currentCode, newRecoveryCode });
      if (ownLimit.status === "ok") currentCode = newRecoveryCode;
    }
    assert.deepEqual(ownLimit, { status: "rate_limited" });
  }, 4316);
});

test("operator enrollment, rotating sessions, revocation, and workspace reads on local Convex", { timeout: 240_000 }, async () => {
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = clientFor(url);
    admin.setAdminAuth(adminKey);
    const anonymous = clientFor(url);
    const first = account();
    const second = account();
    const query = (client, path, args = {}) => client.query(makeFunctionReference(path), args);
    const mutate = (client, path, args = {}) => client.mutation(makeFunctionReference(path), args);
    const isAuthenticated = client => call("Session check", () => query(client, authenticated));
    const taskArgs = workspaceId => ({
      workspaceId,
      filter: { kind: "status", status: "inbox" },
      paginationOpts: { cursor: null, numItems: 8 },
    });

    assert.equal(await isAuthenticated(anonymous), false);
    await denied("Anonymous enrollment", () => mutate(anonymous, enroll, first));
    await denied("Raw provider signup", () => mutate(anonymous, "auth:signUpWithUsernamePassword", first));
    await denied("Public user creation", () => mutate(anonymous, "users:create", {
      method: { name: "usernamePassword", profile: {} },
    }));
    await denied("Weak password enrollment", () => admin.function(enroll, undefined, {
      ...first, password: "short",
    }), "PASSWORD_TOO_SHORT");

    const firstId = await call("Operator enrollment A", () => admin.function(enroll, undefined, first));
    const secondId = await call("Operator enrollment B", () => admin.function(enroll, undefined, second));
    assert.ok(typeof firstId === "string" && typeof secondId === "string" && firstId !== secondId,
      "Enrollment returns two distinct app user IDs");
    await denied("Duplicate enrollment", () => admin.function(enroll, undefined, {
      ...first, password: account().password,
    }), "USERNAME_TAKEN");
    for (const userId of [firstId, secondId]) {
      const sessions = await call("Inspect enrollment sessions", () => admin.function("public:listSessions", "auth", { userId }));
      assert.ok(Array.isArray(sessions) && sessions.length === 0, "Operator enrollment leaves no session");
    }

    const wrong = await call("Wrong-password sign-in", () => mutate(anonymous, signIn, {
      ...first, password: second.password,
    }));
    assert.ok(wrong?.status === "error" && wrong.userError?.error === "INVALID_CREDENTIALS", "Wrong password cannot sign in");
    const unknown = await call("Unknown-user sign-in", () => mutate(anonymous, signIn, account()));
    assert.ok(unknown?.status === "error" && unknown.userError?.error === "INVALID_CREDENTIALS",
      "Public sign-in returns the same credential error for an unknown username");
    const signInAs = async (credentials, userId) => {
      const result = await call("Password sign-in", () => mutate(anonymous, signIn, credentials));
      assert.ok(result?.status === "complete", "Sign-in completes");
      return expectGrant(result.tokens, userId);
    };
    const original = await signInAs(first, firstId);
    const control = await signInAs(second, secondId);
    const clientA = clientFor(url, original.accessToken);
    const clientB = clientFor(url, control.accessToken);
    assert.equal(await isAuthenticated(clientA), true);
    assert.equal(await isAuthenticated(clientB), true);
    await denied("Signed-in enrollment", () => mutate(clientA, enroll, account()));

    const workspaceA = await call("Bootstrap workspace A", () => mutate(clientA, ensurePersonal));
    const workspaceB = await call("Bootstrap workspace B", () => mutate(clientB, ensurePersonal));
    assert.ok(workspaceA.ownerId === firstId && workspaceB.ownerId === secondId && workspaceA._id !== workspaceB._id,
      "Each user bootstraps a distinct workspace they own");
    for (const [client, workspace] of [[clientA, workspaceA], [clientB, workspaceB]]) {
      const own = await call("Owner task read", () => query(client, listTasks, taskArgs(workspace._id)));
      assert.deepEqual(own.page, []);
    }
    await denied("Cross-workspace task read", () => query(clientB, listTasks, taskArgs(workspaceA._id)), "WORKSPACE_UNAVAILABLE");
    await denied("Anonymous task read", () => query(anonymous, listTasks, taskArgs(workspaceA._id)), "UNAUTHENTICATED");

    const rotate = token => call("Refresh session", () => mutate(anonymous, refresh, { refreshToken: token }));
    const rotateGrant = async token => {
      const result = await rotate(token);
      assert.ok(result?.kind === "rotated", "Refresh returns a rotated grant");
      return expectGrant(result.tokens, firstId);
    };
    const renewed = await rotateGrant(original.refreshToken);
    assert.ok(renewed.refreshToken !== original.refreshToken, "Refresh rotates the token");
    const retried = await rotateGrant(original.refreshToken);
    assert.ok(retried.refreshToken !== renewed.refreshToken && retried.refreshToken !== original.refreshToken,
      "Retry issues a separate successor");
    const latest = await rotateGrant(retried.refreshToken);
    assert.ok(latest.refreshToken !== retried.refreshToken, "The retry successor can refresh");
    const refreshedClient = clientFor(url, latest.accessToken);
    assert.equal(await isAuthenticated(refreshedClient), true);
    const refreshedTasks = await call("Refreshed owner read", () => query(refreshedClient, listTasks, taskArgs(workspaceA._id)));
    assert.deepEqual(refreshedTasks.page, []);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal(await call("Sign-out", () => mutate(anonymous, signOut, { refreshToken: latest.refreshToken })), null);
    }
    const revoked = await rotate(latest.refreshToken);
    assert.ok(revoked?.kind === "noSession" && !Object.hasOwn(revoked, "tokens"),
      "A revoked refresh token returns no session or grant");
    assert.equal(await isAuthenticated(refreshedClient), false);
    assert.equal(await isAuthenticated(clientA), false);
    await denied("Revoked task read", () => query(refreshedClient, listTasks, taskArgs(workspaceA._id)), "UNAUTHENTICATED");
    assert.equal(await isAuthenticated(clientB), true);
  });
});
