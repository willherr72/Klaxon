import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { openProviderTokens, sealProviderTokens } from "../convex/model/providerTokens";

const renewal = anyApi.integrationSecrets;
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

async function setup(expiresAt = Date.now() - 1, refreshToken: string | null = "synthetic-refresh") {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/integrationSecrets.ts": () => import("../convex/integrationSecrets"),
  } });
  const row = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const workspace = await ensurePersonalWorkspace(db, userId);
    const id = await db.insert("integrationConnections", { workspaceId: workspace._id, userId,
      publicId: "linear", accountId: "viewer", provider: "linear", scopeIds: ["team-a", "team-b"],
      requestedScopes: ["read"], state: "reauthorization_required", revision: 1, createdAt: 1, updatedAt: 1 });
    return (await db.get(id))!;
  });
  const address = { connectionId: row._id, workspaceId: row.workspaceId };
  const install = { ...address, accountId: "viewer", provider: "linear", grantedScopes: ["read"] };
  const current = { accessToken: "synthetic-access", expiresAt, ...(refreshToken && { refreshToken }) };
  await t.mutation(renewal.store, { ...install, expectedConnectionRevision: 1, expectedSecretRevision: 0,
    ...await sealProviderTokens(row, 1, current) });
  const args = { ...address, expectedConnectionRevision: 2, expectedSecretRevision: 1, claimId: "team-a-claim" };
  const next = { accessToken: "synthetic-successor", refreshToken: "synthetic-next-refresh", expiresAt: Date.now() + 3_600_000 };
  const sealedNext = await sealProviderTokens(row, 2, next);
  return { t, row, install, args, next, sealedNext };
}

test("two teams share one exchange, even after a lost claim acknowledgement; rotation preserves both scans", async () => {
  const { t, row, args, next, sealedNext } = await setup();
  await t.run(async ({ db }) => {
    for (const teamId of row.scopeIds) {
      await db.insert("syncCheckpoints", { workspaceId: row.workspaceId, connectionId: row._id,
        publicId: teamId, stream: "assigned_issues:" + teamId, cursor: "saved-" + teamId,
        revision: 3, createdAt: 1, updatedAt: 2, linearCadence: {
          intervalHours: 6, ownerId: row.userId, revision: 4, connectionRevision: 2, nextAt: Date.now() + 60_000 },
        linearScan: { connectionRevision: 2, inProgress: true } });
    }
  });
  const snapshot = () => t.run(async ({ db }) => ({
    connection: await db.get(row._id), checkpoints: await db.query("syncCheckpoints").collect() }));
  const before = await snapshot();
  const claims = [args, { ...args, claimId: "team-b-claim" }];
  const results = await Promise.all(claims.map(claim => t.mutation(renewal.claimLinearRenewal, claim)));
  expect(results.map(result => result.state).sort()).toEqual(["busy", "claimed"]);
  const owner = claims[results.findIndex(result => result.state === "claimed")];
  const other = claims[results.findIndex(result => result.state === "busy")];
  const replay = await t.mutation(renewal.claimLinearRenewal, owner);
  expect(replay.state).toBe("busy");
  expect(replay.retryAt).toBeGreaterThan(Date.now());
  expect(await t.mutation(renewal.finishLinearRenewal, { ...other, ...sealedNext })).toEqual({ state: "changed" });
  expect(await t.mutation(renewal.refuseLinearRenewal, other)).toEqual({ state: "changed" });
  expect(await t.mutation(renewal.finishLinearRenewal, { ...owner, ...sealedNext })).toEqual({ state: "rotated" });
  expect(await snapshot()).toEqual(before);
  const stored = await t.query(renewal.readSealed, { connectionId: row._id, workspaceId: row.workspaceId, expectedConnectionRevision: 2 });
  expect(stored.revision).toBe(2);
  expect(await openProviderTokens(row, 2, stored)).toEqual(next);
  expect(await t.mutation(renewal.refuseLinearRenewal, owner)).toEqual({ state: "changed" });
  expect(await t.mutation(renewal.claimLinearRenewal, { ...owner, expectedSecretRevision: 2, rejected: true }))
    .toEqual({ state: "claimed" });
});

test.each(["abandoned", "refused"])("an exchange that was %s cannot resend or finish later; new consent can renew", async outcome => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { t, args, sealedNext, install } = await setup();
  await t.mutation(renewal.claimLinearRenewal, args);
  if (outcome === "abandoned") vi.setSystemTime(Date.now() + 60_001);
  else expect(await t.mutation(renewal.refuseLinearRenewal, args)).toEqual({ state: "reauthorize" });
  const freshAttempt = { ...args, claimId: "new-attempt" };
  expect(await t.mutation(renewal.claimLinearRenewal, freshAttempt)).toEqual({ state: "reauthorize" });
  expect(await t.mutation(renewal.finishLinearRenewal, { ...args, ...sealedNext })).toEqual({ state: "changed" });
  await t.mutation(renewal.store, { ...install, expectedConnectionRevision: 2, expectedSecretRevision: 1, ...sealedNext });
  expect(await t.mutation(renewal.claimLinearRenewal, { ...freshAttempt, expectedConnectionRevision: 3,
    expectedSecretRevision: 2, rejected: true })).toEqual({ state: "claimed" });
});

test("only the current claim can share a confirmed rate limit, and only one new exchange starts at the deadline", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { t, args, sealedNext } = await setup();
  const now = Date.now() + 1000, other = { ...args, claimId: "other-team" };
  await t.mutation(renewal.claimLinearRenewal, args);
  expect(await t.mutation(renewal.deferLinearRenewal, other)).toEqual({ state: "changed" });
  vi.setSystemTime(now);
  expect(await t.mutation(renewal.deferLinearRenewal, args)).toEqual({ state: "deferred", retryAt: now + 30_000 });
  expect(await t.mutation(renewal.refuseLinearRenewal, args)).toEqual({ state: "changed" });
  expect(await t.mutation(renewal.finishLinearRenewal, { ...args, ...sealedNext })).toEqual({ state: "changed" });
  vi.setSystemTime(now + 29_999);
  expect(await t.mutation(renewal.claimLinearRenewal, other)).toEqual({ state: "busy", retryAt: now + 30_000 });
  vi.setSystemTime(now + 30_000);
  expect(await t.mutation(renewal.claimLinearRenewal, args)).toEqual({ state: "changed" });
  const attempts = [other, { ...args, claimId: "third-team" }];
  const results = await Promise.all(attempts.map(claim => t.mutation(renewal.claimLinearRenewal, claim)));
  expect(results.map(result => result.state).sort()).toEqual(["busy", "claimed"]);
  expect(await t.mutation(renewal.deferLinearRenewal, args)).toEqual({ state: "changed" });
  const winner = attempts[results.findIndex(result => result.state === "claimed")];
  expect(await t.mutation(renewal.finishLinearRenewal, { ...winner, ...sealedNext })).toEqual({ state: "rotated" });
});

test("a long token endpoint retry hint protects the grant across teams until its full deadline", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { t, args } = await setup();
  const now = Date.now() + 1000, twoDays = 2 * 86_400_000;
  await t.mutation(renewal.claimLinearRenewal, args);
  vi.setSystemTime(now);
  expect(await t.mutation(renewal.deferLinearRenewal, { ...args, retryAfterMs: twoDays }))
    .toEqual({ state: "deferred", retryAt: now + twoDays });
  vi.setSystemTime(now + 86_400_000);
  const other = { ...args, claimId: "other-team" };
  expect(await t.mutation(renewal.claimLinearRenewal, other)).toEqual({ state: "busy", retryAt: now + twoDays });
  vi.setSystemTime(now + twoDays);
  expect(await t.mutation(renewal.claimLinearRenewal, other)).toEqual({ state: "claimed" });
});

test("a late refusal for the same expired claim can require sign-in but a late 429 cannot reopen it", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { t, args } = await setup();
  await t.mutation(renewal.claimLinearRenewal, args);
  vi.setSystemTime(Date.now() + 61_000);
  expect(await t.mutation(renewal.deferLinearRenewal, args)).toEqual({ state: "changed" });
  expect(await t.mutation(renewal.refuseLinearRenewal, args)).toEqual({ state: "reauthorize" });
});

test("only expired or rejected grants can be claimed and a missing refresh token requires new consent", async () => {
  const valid = await setup(Date.now() + 60_000);
  expect(await valid.t.mutation(renewal.claimLinearRenewal, valid.args)).toEqual({ state: "changed" });
  expect(await valid.t.mutation(renewal.claimLinearRenewal, { ...valid.args, rejected: true })).toEqual({ state: "claimed" });
  const missing = await setup(Date.now() - 1000, null);
  expect(await missing.t.mutation(renewal.claimLinearRenewal, missing.args)).toEqual({ state: "reauthorize" });
});

test.each(["paused", "disconnected", "removed owner", "different teams", "different grants", "different provider", "new consent"] as const)(
  "an outstanding exchange cannot change a connection after %s", async change => {
    const { t, row, args, install, sealedNext } = await setup();
    await t.mutation(renewal.claimLinearRenewal, args);
    if (change === "new consent") await t.mutation(renewal.store, { ...install,
      expectedConnectionRevision: 2, expectedSecretRevision: 1, ...sealedNext });
    else await t.run(async ({ db }) => {
      if (change === "removed owner") await db.delete((await db.query("memberships").unique())!._id);
      else if (change === "different teams") await db.patch(row._id, { scopeIds: ["another-team"] });
      else if (change === "different grants") await db.patch(row._id, { grantedScopes: ["write"] });
      else if (change === "different provider") await db.patch(row._id, { provider: "github" });
      else await db.patch(row._id, { state: change });
    });
    const before = await t.run(({ db }) => db.query("integrationSecrets").unique());
    expect(await t.mutation(renewal.claimLinearRenewal, args)).toEqual({ state: "changed" });
    expect(await t.mutation(renewal.refuseLinearRenewal, args)).toEqual({ state: "changed" });
    expect(await t.mutation(renewal.finishLinearRenewal, { ...args, ...sealedNext })).toEqual({ state: "changed" });
    expect(await t.run(({ db }) => db.query("integrationSecrets").unique())).toEqual(before);
});

test("the successor must be bound to this consent and next revision, unexpired, and carry a new refresh token", async () => {
  const { t, row, args, next } = await setup();
  await t.mutation(renewal.claimLinearRenewal, args);
  const before = await t.run(({ db }) => db.query("integrationSecrets").unique());
  for (const sealed of [
    await sealProviderTokens({ ...row, accountId: "another-account" }, 2, next),
    await sealProviderTokens(row, 1, next),
    await sealProviderTokens(row, 2, { ...next, expiresAt: Date.now() - 1 }),
    await sealProviderTokens(row, 2, { ...next, refreshToken: undefined }),
    await sealProviderTokens(row, 2, { ...next, refreshToken: "synthetic-refresh" }),
  ]) {
    expect(await t.mutation(renewal.finishLinearRenewal, { ...args, ...sealed })).toEqual({ state: "changed" });
  }
  expect(await t.run(({ db }) => db.query("integrationSecrets").unique())).toEqual(before);
});
