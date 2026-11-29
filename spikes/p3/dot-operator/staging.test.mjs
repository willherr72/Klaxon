import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkDiscovery, freshSnapshot, readInitialization, checkRetiredOwner, refreshOperatorSession, verifyGrantRevocation } from "./operator.mjs";

test("revocation evidence requires the same probe to be denied during its lifetime", async () => {
  for (const expiresAt of [Date.now() + 60_000, Date.now()]) {
    let revoked = false;
    const result = verifyGrantRevocation(() => revoked ? 401 : 200, () => { revoked = true; }, expiresAt);
    if (expiresAt > Date.now()) assert.equal(await result, 401);
    else await assert.rejects(result, /Probe expired/);
    assert.ok(revoked);
  }
  await assert.rejects(verifyGrantRevocation(() => 200, () => {}, Date.now() + 60_000), /still accepted/);
});

test("operator refresh installs only a complete successor for the same synthetic owner", async () => {
  const current = { userId: "owner", accessToken: "old-access", refreshToken: "old-refresh" };
  const next = { userId: "owner", accessToken: "new-access", refreshToken: "new-refresh" };
  let reply;
  const anonymous = { async mutation(path, args) {
    assert.equal(path, "auth:refreshSession");
    assert.deepEqual(args, { refreshToken: current.refreshToken });
    return reply;
  } };
  const installed = [];
  const owner = { setAuth: token => installed.push(token) };
  for (reply of [{ kind: "noSession" }, { kind: "rotated", tokens: { ...next, userId: "another-owner" } },
    { kind: "rotated", tokens: { ...next, refreshToken: "" } }, { kind: "rotated", tokens: { ...next, accessToken: "" } }]) {
    await assert.rejects(refreshOperatorSession(anonymous, owner, current), /Synthetic owner session/);
    assert.deepEqual(installed, []);
  }
  reply = { kind: "rotated", tokens: next };
  assert.deepEqual(await refreshOperatorSession(anonymous, owner, current), next);
  assert.deepEqual(installed, [next.accessToken]);
});
import { cleanup, designatedTarget, stage, stageEnvironment } from "./staging.mjs";

test("retirement distinguishes a rejected owner token from a failed session check", async () => {
  const target = "https://fixture.example";
  async function probe(response) {
    return checkRetiredOwner(target, "synthetic", async (url, options) => {
      assert.equal(url, target + "/api/query");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, "Bearer synthetic");
      assert.equal(JSON.parse(options.body).path, "auth:isAuthenticated");
      return response;
    });
  }
  assert.equal(await probe(new Response(null, { status: 401 })), "denied");
  assert.equal(await probe(Response.json({ status: "success", value: false })), "denied");
  assert.equal(await probe(Response.json({ status: "success", value: true })), "authenticated");
  assert.equal(await probe(Response.json({ status: "error" })), "unverified");
  assert.equal(await probe(Response.json({ status: "success" })), "unverified");
  assert.equal(await probe(new Response(null, { status: 503 })), "unverified");
  assert.equal(await checkRetiredOwner(target, "synthetic", async () => { throw new Error("offline"); }), "unverified");
});

test("initialization accepts the negotiated SDK event stream and ordinary JSON", async () => {
  const rpc = { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25" } };
  assert.deepEqual(await readInitialization(Response.json(rpc)), rpc);
  const event = "event: message\r\ndata: " + JSON.stringify(rpc) + "\r\n\r\n";
  const headers = { "content-type": "text/event-stream; charset=utf-8" };
  assert.deepEqual(await readInitialization(new Response(event, { headers })), rpc);
  await assert.rejects(readInitialization(new Response(": heartbeat\n\n", { headers })), /Missing streamed/);
});

test("discovery verifies the public challenge, pinned issuer and exact task scopes before handoff", async () => {
  const site = "https://fixture.example";
  const path = "/.well-known/oauth-protected-resource/mcp";
  const resource = { resource: site + "/mcp", authorization_servers: [site], scopes_supported: ["tasks:read", "tasks:write"] };
  const issuer = { issuer: site, authorization_endpoint: site + "/dot-oauth/authorize",
    token_endpoint: site + "/dot-oauth/token", code_challenge_methods_supported: ["S256"] };
  const fetcher = async (url, options) => {
    assert.equal(options.redirect, "error");
    if (url === resource.resource) return new Response(null, { status: 401,
      headers: { "WWW-Authenticate": 'Bearer resource_metadata="' + site + path + '"' } });
    if (url === site + path) return Response.json(resource);
    assert.equal(url, site + "/.well-known/oauth-authorization-server");
    return Response.json(issuer);
  };
  await checkDiscovery(site, resource.resource, fetcher);
  resource.scopes_supported.push("planning:apply");
  await assert.rejects(checkDiscovery(site, resource.resource, fetcher), /resource metadata/);
});

test("designation accepts only an explicit matching Development deployment and padded standard Base64", () => {
  const values = {
    KLAXON_DOT_DEV_NAME: "fixture-testing",
    KLAXON_DOT_CONFIRM_FRESH: "fixture-testing",
    KLAXON_DOT_DEV_KEY: "dev:fixture-testing|test+/==",
  };
  assert.equal(designatedTarget(values).site, "https://fixture-testing.convex.site");
  assert.equal(designatedTarget(values).url, "https://fixture-testing.convex.cloud");
  for (const overrides of [
    { KLAXON_DOT_CONFIRM_FRESH: "different" }, { KLAXON_DOT_DEV_KEY: "prod:fixture-testing|test+/==" },
    { KLAXON_DOT_DEV_KEY: "dev:different-site|test+/==" }, { KLAXON_DOT_DEV_KEY: "dev:fixture-testing|wrong\nvalue" },
    { KLAXON_DOT_DEV_NAME: "fixture-testing.evil.example" },
  ]) assert.throws(() => designatedTarget({ ...values, ...overrides }), /explicitly designated/);
  assert.equal(Object.hasOwn(stageEnvironment(), "KLAXON_DOT_DEV_KEY"), false);
  assert.equal(Object.hasOwn(stageEnvironment(), "CONVEX_DEPLOY_KEY"), false);
});

test("preflight fails closed for any tables, functions, environment, or canonical origin mismatch", () => {
  const url = "https://fixture-testing.convex.cloud";
  const clean = { tablesOut: "", tablesErr: "There are no tables in the database.", envOut: "",
    envErr: "No environment variables set.", spec: { url, functions: [] } };
  assert.equal(freshSnapshot(clean, url), true);
  assert.equal(freshSnapshot({ ...clean, tablesOut: "tasks" }, url), false);
  assert.equal(freshSnapshot({ ...clean, envOut: "PROVIDER_SECRET" }, url), false);
  assert.equal(freshSnapshot({ ...clean, spec: { ...clean.spec, functions: [{}] } }, url), false);
  assert.equal(freshSnapshot(clean, "https://other-fixture.convex.cloud"), false);
});

test("temporary staging adds verification tools and removes only its marked directory", async () => {
  const root = await realpath(tmpdir());
  const neighbor = await mkdtemp(join(root, "klaxon-p3-dot-neighbor-"));
  await writeFile(join(neighbor, "keep"), "survives");
  const staged = await stage({ stageFixture: async project => {
    await mkdir(join(project, "convex"), { recursive: true });
    await writeFile(join(project, "convex", "schema.ts"), "export default defineSchema({});");
  } });
  try {
    assert.match(await readFile(join(staged.project, "convex", "schema.ts"), "utf8"), /dotOperatorState/);
    assert.match(await readFile(join(staged.project, "convex", "dotOperator.ts"), "utf8"), /export const requireEmpty/);
    await assert.rejects(() => cleanup(neighbor));
    await cleanup(staged.directory);
    await assert.rejects(() => stat(staged.directory), { code: "ENOENT" });
    assert.equal(await readFile(join(neighbor, "keep"), "utf8"), "survives");
  } finally {
    assert.equal(await realpath(neighbor), neighbor);
    await rm(join(neighbor, "keep"));
    await rm(neighbor, { recursive: true });
  }
});

test("staging refuses a scheduled cron module and removes its temporary directory", async () => {
  let directory;
  await assert.rejects(stage({ stageFixture: async project => {
    directory = join(project, "..");
    await mkdir(join(project, "convex"), { recursive: true });
    await writeFile(join(project, "convex", "schema.ts"), "export default defineSchema({});");
    await writeFile(join(project, "convex", "crons.ts"), "synthetic cron");
  } }), /omit all scheduled cron jobs/);
  await assert.rejects(() => stat(directory), { code: "ENOENT" });
});
