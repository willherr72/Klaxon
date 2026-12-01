import { expect, test } from "vitest";
import { convexTest } from "convex-test";
import { api } from "../convex/_generated/api";
import * as auth from "../convex/auth";
import schema from "../convex/schema";
import * as users from "../convex/users";

test("operator enrollment and raw user creation are internal Convex mutations", () => {
  for (const mutation of [auth.enrollWithUsernamePassword, users.create]) {
    expect(mutation.isMutation).toBe(true);
    expect(mutation.isInternal).toBe(true);
  }
  expect(auth).not.toHaveProperty("signUpWithUsernamePassword");
});

test("anonymous clients can register and recover through the guarded account mutations", () => {
  for (const name of ["registerAccount", "recoverAccount"]) {
    expect(auth).toHaveProperty(name, expect.objectContaining({ isPublic: true, isMutation: true }));
  }
});

test("registration resumes after a saturated signup window expires", async () => {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.js": () => import("../convex/_generated/server"),
    "../convex/auth.ts": () => import("../convex/auth"),
  } });
  const budgetId = await t.run(({ db }) => db.insert("registrationAttempts", { count: 24, resetsAt: Date.now() + 60_000 }));
  // The provider can reject this username before accessing its credential components.
  const request = { username: " space", password: "a synthetic fixture password", recoveryCode: "a".repeat(64) };
  expect(await t.mutation(api.auth.registerAccount, request)).toEqual({ status: "rate_limited" });
  await t.run(({ db }) => db.patch(budgetId, { resetsAt: 0 }));
  expect(await t.mutation(api.auth.registerAccount, request)).toEqual({ status: "invalid" });
  expect(await t.run(({ db }) => db.query("registrationAttempts").unique())).toMatchObject({ count: 1 });
});

test("clients can sign in, refresh, sign out, and check their session", () => {
  for (const mutation of [auth.signInWithUsernamePassword, auth.refreshSession, auth.signOut]) {
    expect(mutation.isMutation).toBe(true);
    expect(mutation.isPublic).toBe(true);
  }
  expect(auth.isAuthenticated.isQuery).toBe(true);
  expect(auth.isAuthenticated.isPublic).toBe(true);
});

test("owner sessions last a year and expire after 90 days without a refresh", () => {
  const day = 24 * 60 * 60;
  expect(auth.sessionMaxLifetimeSeconds).toBe(365 * day);
  expect(auth.refreshInactivityTimeoutSeconds).toBe(90 * day);
  expect(auth.refreshInactivityTimeoutSeconds).toBeLessThanOrEqual(auth.sessionMaxLifetimeSeconds);
});
