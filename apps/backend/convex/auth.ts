import { DEFAULT_MIN_PASSWORD_LENGTH } from "@convex-dev/auth/methods/username-password";
import { setupUsernamePassword, type SignInResult } from "@convex-dev/auth/methods/username-password/server";
import { setupConvexAuth } from "@convex-dev/auth/server";
import type { RegisteredMutation } from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import { api, components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, mutation, type MutationCtx } from "./_generated/server";
import { revokeGrantsForUser } from "./model/oauthServerStore";
import { sha256 } from "./model/operations";

const day = 24 * 60 * 60;
// Owner devices keep their session in the Android Keystore or Windows DPAPI. Sign-in lasts up to a year,
// and a session that has not refreshed for 90 days (a lost or retired device) expires sooner.
export const sessionMaxLifetimeSeconds = 365 * day;
export const refreshInactivityTimeoutSeconds = 90 * day;
const auth = setupConvexAuth({ component: components.auth, sessionMaxLifetimeSeconds, refreshInactivityTimeoutSeconds });
export const { signOut, refreshSession, isAuthenticated } = auth;

const passwordAuth = setupUsernamePassword(auth, {
  component: components.authPassword,
  usernameComponent: components.authUsername,
}).attachUserCallbacks({ createUser: internal.users.create });

const credentialsArgs = { username: v.string(), password: v.string() };
type Credentials = { username: string; password: string };

// Convex 1.51 exposes this hook on registered mutations at runtime. Keep the
// version dependency here so account endpoints control which results they expose.
function passwordHandler<T>(registered: RegisteredMutation<"public", Credentials, Promise<T>>) {
  return (registered as typeof registered & { _handler(ctx: MutationCtx, args: Credentials): Promise<T> })._handler;
}

export const signInWithUsernamePassword = mutation({
  args: { ...credentialsArgs, expectedOwner: v.optional(v.id("users")) },
  handler: async (ctx, { username, password, expectedOwner }): Promise<SignInResult> => {
    const result = await passwordHandler(passwordAuth.signInWithUsernamePassword)(ctx, { username, password });
    if (result.status === "error") return { status: "error", userError: { error: "INVALID_CREDENTIALS" } };
    if (expectedOwner !== undefined && result.tokens.userId !== expectedOwner) {
      // Revoke only the newly issued grant before the transaction commits.
      await ctx.runMutation(api.auth.signOut, { refreshToken: result.tokens.refreshToken });
      return { status: "error", userError: { error: "INVALID_CREDENTIALS" } };
    }
    return result;
  },
});

async function enroll(ctx: MutationCtx, credentials: Credentials) {
  const result = await passwordHandler(passwordAuth.signUpWithUsernamePassword)(ctx, credentials);
  if (result.status === "error") return result;

  const userId = ctx.db.normalizeId("users", result.tokens.userId);
  if (userId === null) throw new Error("Enrollment returned an invalid user ID");
  // Both enrollment flows start signed out, including when the client loses the reply.
  await ctx.runMutation(api.auth.signOut, { refreshToken: result.tokens.refreshToken });
  return { status: "ok" as const, userId };
}

export const enrollWithUsernamePassword = internalMutation({
  args: credentialsArgs,
  returns: v.id("users"),
  handler: async (ctx, credentials): Promise<Id<"users">> => {
    const result = await enroll(ctx, credentials);
    if (result.status === "error") throw new ConvexError(result.userError);
    return result.userId;
  },
});

const accountArgs = { ...credentialsArgs, recoveryCode: v.string() };
const accountResult = v.object({ status: v.union(
  v.literal("ok"), v.literal("invalid"), v.literal("unavailable"), v.literal("rate_limited"),
) });
type AccountResult = Infer<typeof accountResult>;
const validCode = (text: string) => text.length === 64 && /^[0-9a-f]+$/.test(text);
const digest = (value: string) => sha256(new TextEncoder().encode(value));

function boundedCredentials({ username, password }: Credentials) {
  // The provider accepts up to 100 Unicode code points (two UTF-16 units each).
  return username.length > 0 && username.length <= 200 && password.length >= DEFAULT_MIN_PASSWORD_LENGTH && password.length <= 200;
}

function nextAttempt(budget: { count: number; resetsAt: number } | null | undefined, limit: number) {
  const now = Date.now();
  if (!budget || now >= budget.resetsAt) return { count: 1, resetsAt: now + 60_000 };
  if (budget.count >= limit) return null;
  return { count: budget.count + 1, resetsAt: budget.resetsAt };
}

async function takeRegistrationAttempt(ctx: MutationCtx) {
  // Concurrent registrations share this read even before the first insert.
  const budget = await ctx.db.query("registrationAttempts").unique();
  const next = nextAttempt(budget, 24);
  if (!next) return false;
  if (budget) await ctx.db.patch(budget._id, next);
  else await ctx.db.insert("registrationAttempts", next);
  return true;
}

export const registerAccount = mutation({
  args: accountArgs,
  returns: accountResult,
  handler: async (ctx, { username, password, recoveryCode }): Promise<AccountResult> => {
    if (!boundedCredentials({ username, password }) || !validCode(recoveryCode)) return { status: "invalid" };
    if (!await takeRegistrationAttempt(ctx)) return { status: "rate_limited" };
    const result = await enroll(ctx, { username, password });
    if (result.status === "error") return { status: result.userError.error === "USERNAME_TAKEN" ? "unavailable" : "invalid" };
    await ctx.db.insert("accountRecovery", { userId: result.userId, codeDigest: await digest(recoveryCode) });
    return { status: "ok" };
  },
});

export const recoverAccount = mutation({
  args: { ...accountArgs, newRecoveryCode: v.string() },
  returns: accountResult,
  handler: async (ctx, { username, password, recoveryCode, newRecoveryCode }): Promise<AccountResult> => {
    if (!boundedCredentials({ username, password }) || !validCode(recoveryCode) ||
        !validCode(newRecoveryCode) || recoveryCode === newRecoveryCode) return { status: "invalid" };
    const rawId = await ctx.runQuery(components.authUsername.public.getUserIdByUsername, { username });
    const userId = rawId && ctx.db.normalizeId("users", rawId);
    if (!userId) return { status: "invalid" };
    const recovery = await ctx.db.query("accountRecovery").withIndex("by_user", q => q.eq("userId", userId)).unique();
    if (!recovery) return { status: "invalid" };
    // A wrong proof performs only bounded reads and hashes. Charge the proven
    // account just before the password hash so guesswork cannot lock out owners.
    const nextCodeDigest = await digest(newRecoveryCode);
    const resetDigest = () => digest(JSON.stringify([userId, recoveryCode, newRecoveryCode, password]));
    if (recovery.codeDigest !== await digest(recoveryCode)) {
      // An exact retry proves possession of the successor and matches the
      // previous request. Acknowledge its lost reply without changing state.
      return { status: recovery.codeDigest === nextCodeDigest && recovery.lastResetDigest === await resetDigest() ? "ok" : "invalid" };
    }
    const attempts = nextAttempt(recovery.attempts, 5);
    if (!attempts) return { status: "rate_limited" };
    await ctx.db.patch(recovery._id, { attempts });

    const result = await ctx.runMutation(components.authPassword.public._internal_dangerous_setPassword,
      { userId, password, minimumLength: DEFAULT_MIN_PASSWORD_LENGTH });
    if (!result.success) return { status: "invalid" };
    const sessions = await ctx.runQuery(components.auth.public.listSessions, { userId });
    await ctx.runMutation(components.auth.public.revokeSessions, { sessionIds: sessions.map(session => session.sessionId) });
    // Agent access approved with the old password through Klaxon's OAuth sign-in ends too.
    await revokeGrantsForUser(ctx.db, userId, Date.now());
    await ctx.db.patch(recovery._id, { codeDigest: nextCodeDigest, lastResetDigest: await resetDigest() });
    return { status: "ok" };
  },
});
