import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { backend, cleanup, stage, stageEnvironment } from "./staging.mjs";
import { checkRetiredOwner, refreshOperatorSession } from "./operator.mjs";

const require = createRequire(pathToFileURL(join(backend, "package.json")));
const { ConvexHttpClient } = require("convex/browser");
const { makeFunctionReference: ref } = require("convex/server");
const { withLocalProvider } = await import(pathToFileURL(join(backend, "test", "provider.local.mjs")).href);
test("the staged local deployment attests one scoped task and denies its revoked grant", { timeout: 240_000 }, async () => {
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const { directory, project } = await stage();
    try {
      function cli(args, input) {
        const result = spawnSync(process.execPath, [join(backend, "node_modules", "convex", "bin", "main.js"), ...args], {
          cwd: project, input, windowsHide: true, timeout: 120_000, stdio: ["pipe", "ignore", "ignore"],
          env: { ...stageEnvironment(), CI: "1", CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey,
            CONVEX_PROVISION_HOST: "http://127.0.0.1:0", CONVEX_VERSION_API_ORIGIN: "http://127.0.0.1:0" },
        });
        assert.equal(result.status, 0, "Local staged Convex CLI command failed");
      }
      cli(["deploy", "--yes", "--typecheck", "disable"]);
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      assert.equal(await admin.function("dotOperator:requireEmpty", undefined, {}), true);
      const account = { username: "dot-owner-" + randomUUID(), password: randomBytes(32).toString("hex") };
      const userId = await admin.function("dotOperator:enroll", undefined, account);
      const anon = new ConvexHttpClient(url, { logger: false });
      const grant = await anon.mutation(ref("auth:signInWithUsernamePassword"), account);
      assert.equal(grant.status, "complete");
      assert.equal(grant.tokens.userId, userId);
      const owner = new ConvexHttpClient(url, { auth: grant.tokens.accessToken, logger: false });
      const workspace = await owner.mutation(ref("workspaces:ensurePersonal"), {});
      await owner.mutation(ref("agentCredentials:issue"), { workspaceId: workspace._id,
        scopes: ["tasks:read", "tasks:write"], tokenHash: randomBytes(32).toString("hex"),
        label: "Dot disposable task fixture", expiresAt: Date.now() + 600_000 });
      async function recoverGrant(tokenHash) {
        assert.deepEqual(await admin.function("dotOperator:retire", undefined, {}),
          { grantRevoked: true, ownerSessionsRevoked: true });
        const password = randomBytes(32).toString("hex");
        const recovered = await admin.function("dotOperator:recoverBeforeConsent", undefined, { password, tokenHash });
        assert.deepEqual(recovered, { userId, username: account.username });
        const session = await anon.mutation(ref("auth:signInWithUsernamePassword"), { username: recovered.username, password });
        assert.equal(session.status, "complete");
        assert.equal(session.tokens.userId, userId);
        owner.setAuth(session.tokens.accessToken);
        const credential = await owner.mutation(ref("agentCredentials:issue"), { workspaceId: workspace._id,
          scopes: ["tasks:read", "tasks:write"], tokenHash,
          label: "Dot disposable task fixture", expiresAt: Date.now() + 600_000 });
        return { credential, tokens: session.tokens };
      }
      // Mirror the two retired pre-consent grants in the disposable test scenario.
      const previous = await recoverGrant(randomBytes(32).toString("hex"));
      const bearer = "klx_" + randomBytes(32).toString("hex");
      const tokenHash = createHash("sha256").update(bearer).digest("hex");
      const { credential: cred, tokens } = await recoverGrant(tokenHash);
      for (const old of [grant.tokens, previous.tokens]) {
        assert.equal((await anon.mutation("auth:refreshSession", { refreshToken: old.refreshToken })).kind, "noSession");
      }
      const principal = { issuer: "https://dot-fixture.convex.site", subject: "klaxon-dot-fixture", clientId: "synthetic-test" };
      cli(["env", "set", "KLAXON_OAUTH_BINDINGS"], JSON.stringify([{
        ...principal, workspacePublicId: workspace.publicId, credentialPublicId: cred.publicId,
      }]));
      const boundSession = await refreshOperatorSession(anon, owner, tokens);
      assert.equal((await owner.mutation(ref("agentCredentials:bindOAuth"), { workspaceId: workspace._id,
        publicId: cred.publicId, expectedPrincipal: principal })).oauthBound, true);
      const taskPublicId = randomUUID(), createOperationId = randomUUID(), updateOperationId = randomUUID();
      const inspect = (updated, revoked) => admin.function("dotOperator:inspect", undefined, {
        workspaceId: workspace._id, userId, credentialPublicId: cred.publicId, taskPublicId,
        title: updated ? "Changed synthetic task" : "Synthetic task", updated, revoked,
        clientId: principal.clientId, issuer: principal.issuer, createOperationId, updateOperationId,
      });
      assert.equal((await inspect(false, false)).tasks, 0);
      const rawBearer = await fetch(new URL("/mcp", siteUrl), { method: "POST", redirect: "error",
        headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" }, body: "{}" });
      await rawBearer.body?.cancel();
      assert.equal(rawBearer.status, 401);
      // The public staged issuer requires hosted HTTPS. The local rehearsal supplies
      // verified synthetic claims to the same internal task handlers as MCP.
      const verifiedOAuth = { ...principal, scopes: ["tasks:read", "tasks:write"], expiresAt: Date.now() + 600_000 };
      assert.equal((await admin.function("agentCredentials:openMcpRequest", undefined, { verifiedOAuth })).workspacePublicId,
        workspace.publicId);
      const auth = { workspacePublicId: workspace.publicId, verifiedOAuth };
      const origin = "mcp";
      const call = (name, args) => admin.function("agentTasks:" + name, undefined, { ...args, ...auth, origin });
      const create = { publicId: taskPublicId, operationId: createOperationId, reason: "Synthetic rehearsal",
        task: { title: "Synthetic task", status: "ready" } };
      const receipt = await call("create", create);
      await call("update", { publicId: taskPublicId, operationId: updateOperationId, reason: "Synthetic rehearsal",
        expectedRevision: 1, patch: { title: "Changed synthetic task" } });
      assert.deepEqual(await call("create", create), receipt);
      const beforeRetire = await inspect(true, false);
      assert.equal(beforeRetire.tasks, 1);
      assert.equal(beforeRetire.activityEvents, 2);
      // The operator waits for a human before invoking the owner-only revoke command.
      const access = boundSession.accessToken;
      assert.equal(await checkRetiredOwner(url, access), "authenticated");
      const expiry = JSON.parse(Buffer.from(access.split(".")[1], "base64url")).exp * 1000;
      assert.ok(Number.isFinite(expiry) && expiry <= Date.now() + 61_000);
      await delay(Math.max(0, expiry - Date.now()));
      let status = await checkRetiredOwner(url, access);
      while (status === "authenticated" && Date.now() < expiry + 65_000) {
        await delay(1000);
        status = await checkRetiredOwner(url, access);
      }
      assert.equal(status, "denied", "the original synthetic owner access token must have expired");
      const openAgent = () => admin.function("agentCredentials:openMcpRequest", undefined, { verifiedOAuth });
      assert.equal((await openAgent()).workspacePublicId, workspace.publicId);
      const renewed = await refreshOperatorSession(anon, owner, boundSession);
      await owner.mutation(ref("agentCredentials:revoke"), { workspaceId: workspace._id, publicId: cred.publicId });
      await assert.rejects(openAgent(), /AGENT_UNAUTHORIZED/);
      assert.equal((await inspect(true, true)).tasks, 1);
      assert.deepEqual(await admin.function("dotOperator:retire", undefined, {}),
        { grantRevoked: true, ownerSessionsRevoked: true });
      assert.equal(await owner.query(ref("auth:isAuthenticated"), {}), false);
      assert.equal(await checkRetiredOwner(url, renewed.accessToken), "denied");
      assert.equal((await anon.mutation("auth:refreshSession", { refreshToken: renewed.refreshToken })).kind, "noSession");
      assert.deepEqual(await admin.function("dotOperator:retire", undefined, {}),
        { grantRevoked: true, ownerSessionsRevoked: true });
      assert.equal((await inspect(true, true)).revoked, true);
      await assert.rejects(admin.function("agentCredentials:openMcpRequest", undefined, { verifiedOAuth }), /AGENT_UNAUTHORIZED/);
      const rejected = await fetch(new URL("/mcp", siteUrl), { method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json" }, body: "{}" });
      await rejected.body?.cancel();
      assert.equal(rejected.status, 401);
      cli(["env", "unset", "KLAXON_OAUTH_BINDINGS"]);
    } finally {
      await cleanup(directory);
    }
  });
});
