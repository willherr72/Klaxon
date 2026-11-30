import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type DatabaseReader } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { calendarError } from "./model/calendarTime";
import { activeDevice, checkDeviceId, deliveryWindowMs, deviceRow, nativeReservation } from "./model/deliveryStore";
import { requireExpectedRevision, runOperation } from "./model/operations";
import { claimTarget, triggerAt } from "./model/reminderStore";

const workspace = { workspaceId: v.id("workspaces") };
const binding = { ...workspace, deviceId: v.string(), subscriptionPublicId: v.string() };
const paired = { ...binding, userId: v.id("users"), grantRevision: v.number() };
const target = { ...paired, deviceRevision: v.number(), reminderPublicId: v.string(),
  reminderRevision: v.number(), occurrencePublicId: v.string() };
const scheduleLimit = 64;
const signingAlgorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

async function verificationKey(spki: string) {
  if (!/^[A-Za-z0-9+/]{392}$/.test(spki)) calendarError("INVALID_ARGUMENT");
  const key = await crypto.subtle.importKey("spki", Uint8Array.from(atob(spki), c => c.charCodeAt(0)),
    signingAlgorithm, false, ["verify"]);
  if ((key.algorithm as RsaKeyAlgorithm).modulusLength !== 2048) calendarError("INVALID_ARGUMENT");
  return key;
}

type Scope = { workspaceId: Id<"workspaces">; userId: Id<"users"> };
type Binding = Scope & { deviceId: string; subscriptionPublicId: string };

function ownerGrant(db: DatabaseReader, { workspaceId, userId }: Scope) {
  return db.query("nativeReminderGrants").withIndex("by_workspace_user", q =>
    q.eq("workspaceId", workspaceId).eq("userId", userId)).unique();
}

async function authority(db: DatabaseReader, scope: Binding) {
  checkDeviceId(scope.deviceId);
  await authorize(db, scope.workspaceId, scope.userId, "manage");
  const [consent, web] = await Promise.all([
    ownerGrant(db, scope), deviceRow(db, scope.workspaceId, scope.userId, scope.deviceId),
  ]);
  const installation = web?.publicId === scope.subscriptionPublicId ? web : null;
  const approval = installation?.nativeApproval;
  const grantRevision = consent?.revision ?? 0;
  const deviceRevision = approval?.revision ?? 0;
  const enabled = consent?.enabled === true && Number.isSafeInteger(grantRevision) && grantRevision > 0;
  const active = !!(enabled && installation && approval?.active && approval.grantRevision === grantRevision &&
    approval.subscriptionRevision === installation.revision && Number.isSafeInteger(deviceRevision) && deviceRevision > 0 &&
    activeDevice(installation, Date.now()));
  return { installation, grant: { enabled, grantRevision, active, deviceRevision } };
}

export const setEnabled = mutation({
  args: { ...workspace, enabled: v.boolean(), operationId: v.string(), expectedRevision: v.number() },
  handler: async (ctx, { workspaceId, enabled, expectedRevision, operationId }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", operationId,
      action: "nativeReminders.setEnabled", expectedRevision: expectedRevision || undefined, input: { enabled, expectedRevision },
    }, async ({ db }) => {
      const previous = await ownerGrant(db, { workspaceId, userId });
      requireExpectedRevision(expectedRevision, previous?.revision ?? 0);
      const revision = previous?.enabled === enabled ? previous.revision : expectedRevision + 1;
      if (!Number.isSafeInteger(revision)) calendarError("INVALID_STATE");
      if (previous) await db.patch("nativeReminderGrants", previous._id, { enabled, revision });
      else await db.insert("nativeReminderGrants", { workspaceId, userId, enabled, revision });
      return { target: { kind: "workspace", id: workspaceId }, targetPublicId: workspace.publicId,
        revision, beforeRevision: previous?.revision };
    });
  },
});

// Trusted pairing input only. A future bridge must verify installation identity and local consent.
// The browser's grant and registration alone never call this mutation or authorize a native schedule.
export const setDevice = internalMutation({
  args: { ...paired, subscriptionRevision: v.number(), expectedRevision: v.number(), active: v.boolean(),
    postPublicKey: v.optional(v.string()) },
  handler: async ({ db }, args) => {
    const { installation, grant } = await authority(db, args);
    if (!installation || installation.revision !== args.subscriptionRevision) calendarError("DEVICE_UNAVAILABLE");
    requireExpectedRevision(args.grantRevision, grant.grantRevision);
    requireExpectedRevision(args.expectedRevision, grant.deviceRevision);
    if (args.active && (!grant.enabled || !activeDevice(installation, Date.now()))) calendarError("DELIVERY_NOT_ENABLED");
    const revision = grant.deviceRevision + 1;
    if (!Number.isSafeInteger(revision)) calendarError("INVALID_STATE");
    if (args.postPublicKey !== undefined) await verificationKey(args.postPublicKey);
    await db.patch("pushSubscriptions", installation._id, { nativeApproval: {
      active: args.active, revision, grantRevision: grant.grantRevision, subscriptionRevision: installation.revision,
      postPublicKey: args.active ? args.postPublicKey : undefined,
    } });
    return revision;
  },
});

type Target = Binding & { grantRevision: number; deviceRevision: number; reminderPublicId: string; reminderRevision: number };
function matches(route: Doc<"nativeReminderRoutes">, args: Target) {
  return route.userId === args.userId && route.subscriptionPublicId === args.subscriptionPublicId &&
    route.grantRevision === args.grantRevision && route.deviceRevision === args.deviceRevision &&
    route.reminderPublicId === args.reminderPublicId && route.reminderRevision === args.reminderRevision;
}

function attemptForDevice(db: DatabaseReader, occurrence: Doc<"reminderOccurrences">, deviceId: string) {
  return db.query("deliveryAttempts").withIndex("by_workspace_occurrence_device", q => q.eq("workspaceId", occurrence.workspaceId)
    .eq("occurrenceKey", occurrence.occurrenceKey).eq("deviceId", deviceId)).first();
}

export const assign = internalMutation({
  args: target,
  handler: async ({ db }, args) => {
    const { installation, grant } = await authority(db, args);
    if (!installation || !grant.active || grant.deviceRevision !== args.deviceRevision ||
        grant.grantRevision !== args.grantRevision) return false;
    const current = await claimTarget(db, args.workspaceId, args.reminderPublicId, args.reminderRevision, args.occurrencePublicId);
    if (current.status !== "current" || current.occurrence.firedAt !== undefined || current.occurrence.rolledOverAt !== undefined ||
        current.occurrence.state === "fired" || triggerAt(current.occurrence) <= Date.now()) return false;
    const [route, attempted] = await Promise.all([
      nativeReservation(db, args.workspaceId, args.occurrencePublicId, args.deviceId),
      attemptForDevice(db, current.occurrence, args.deviceId),
    ]);
    // These indexed reads and the write contend with dispatch/claim in the same Convex transaction.
    if (attempted) return false;
    if (route) return !route.released && route.subscriptionId === installation._id && matches(route, args);
    await db.insert("nativeReminderRoutes", { ...args, subscriptionId: installation._id,
      released: false, revision: 1, triggerAt: triggerAt(current.occurrence) });
    return true;
  },
});

export const release = internalMutation({
  args: target,
  handler: async ({ db }, args) => {
    const route = await nativeReservation(db, args.workspaceId, args.occurrencePublicId, args.deviceId);
    if (route && matches(route, args) && !route.released) {
      await db.patch("nativeReminderRoutes", route._id, { released: true, revision: route.revision + 1 });
    }
  },
});

export const reportPost = mutation({
  args: { ...binding, grantRevision: v.number(), deviceRevision: v.number(), occurrencePublicId: v.string(),
    reminderRevision: v.number(), routeRevision: v.number(), postedAt: v.number(), signature: v.string() },
  handler: async (ctx, args) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { db } = ctx;
    const { installation, grant } = await authority(db, { ...args, userId });
    const key = installation?.nativeApproval?.postPublicKey;
    if (!installation || !key || !grant.active || grant.grantRevision !== args.grantRevision ||
        grant.deviceRevision !== args.deviceRevision) calendarError("DEVICE_UNAVAILABLE");
    const route = await nativeReservation(db, args.workspaceId, args.occurrencePublicId, args.deviceId);
    if (!route || route.released || route.subscriptionId !== installation._id ||
        route.userId !== userId || route.subscriptionPublicId !== args.subscriptionPublicId ||
        route.grantRevision !== args.grantRevision || route.deviceRevision !== args.deviceRevision ||
        route.reminderRevision !== args.reminderRevision ||
        route.revision !== args.routeRevision || !Number.isSafeInteger(args.postedAt) ||
        args.postedAt < route.triggerAt || args.postedAt >= route.triggerAt + deliveryWindowMs ||
        Date.now() < route.triggerAt) calendarError("ATTEMPT_UNAVAILABLE");
    const message = JSON.stringify(["klaxon.android.post.v1", args.workspaceId, userId, args.deviceId,
      args.subscriptionPublicId, args.grantRevision, args.deviceRevision, args.occurrencePublicId,
      args.reminderRevision, args.routeRevision, args.postedAt]);
    if (!/^[A-Za-z0-9+/]{342}==$/.test(args.signature) || !await crypto.subtle.verify(signingAlgorithm,
      await verificationKey(key), Uint8Array.from(atob(args.signature), c => c.charCodeAt(0)),
      new TextEncoder().encode(message))) calendarError("ATTEMPT_UNAVAILABLE");

    // A receipt can arrive after rollover. Match the original occurrence and parent, while
    // requiring the installation approval and exclusive reservation to still be current above.
    const occurrence = await db.query("reminderOccurrences").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", args.workspaceId).eq("publicId", args.occurrencePublicId)).unique();
    if (!occurrence || occurrence.reminderRevision !== route.reminderRevision ||
        triggerAt(occurrence) !== route.triggerAt) calendarError("ATTEMPT_UNAVAILABLE");
    const parent = await db.get("reminders", occurrence.reminderId);
    if (parent?.workspaceId !== args.workspaceId || parent.publicId !== route.reminderPublicId) calendarError("ATTEMPT_UNAVAILABLE");
    const prior = await attemptForDevice(db, occurrence, args.deviceId);
    if (prior) {
      if (prior.channel !== "native" || prior.status !== "acknowledged" || prior.userId !== userId ||
          prior.subscriptionId !== installation._id || prior.occurrenceId !== occurrence._id ||
          prior.androidPostedAt !== args.postedAt || prior.acknowledgedAt === undefined) calendarError("ATTEMPT_UNAVAILABLE");
      return { acknowledgedAt: prior.acknowledgedAt };
    }
    const closed = ["cancelled", "dismissed", "completed"].includes(occurrence.state);
    if ((closed && args.postedAt >= occurrence.updatedAt) ||
        (occurrence.rolledOverAt !== undefined && args.postedAt >= occurrence.rolledOverAt) ||
        (occurrence.firedBy !== "deliveryWorker" && occurrence.firedAt !== undefined && args.postedAt >= occurrence.firedAt) ||
        (parent.revision !== route.reminderRevision && !closed && occurrence.rolledOverAt === undefined)) {
      calendarError("ATTEMPT_UNAVAILABLE");
    }
    const now = Date.now();
    await db.insert("deliveryAttempts", { workspaceId: args.workspaceId, occurrenceId: occurrence._id,
      occurrenceKey: occurrence.occurrenceKey, subscriptionId: installation._id, subscriptionRevision: installation.revision,
      userId, deviceId: args.deviceId, channel: "native", attempt: 1, status: "acknowledged",
      attemptedAt: args.postedAt, androidPostedAt: args.postedAt, acknowledgedAt: now, finishedAt: now,
      publicId: crypto.randomUUID(), revision: 1, createdAt: now, updatedAt: now });
    return { acknowledgedAt: now };
  },
});

export const schedule = query({
  args: { ...binding, scheduleVersion: v.optional(v.literal(2)) },
  handler: async (ctx, args) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { installation, grant } = await authority(ctx.db, { ...args, userId });
    const scope = { workspaceId: args.workspaceId, userId, deviceId: args.deviceId };
    const snapshot = args.scheduleVersion === 2 ? { scope, grant, scheduleVersion: 2 as const } : { scope, grant };
    if (!installation || !grant.active) return { ...snapshot, complete: true, rows: [] };
    const routes = await ctx.db.query("nativeReminderRoutes").withIndex("by_schedule", q =>
      q.eq("subscriptionId", installation._id).eq("grantRevision", grant.grantRevision)
        .eq("deviceRevision", grant.deviceRevision).eq("released", false)
        .gt("triggerAt", Date.now() - deliveryWindowMs)).take(scheduleLimit + 1);
    if (routes.length > scheduleLimit) return { ...snapshot, complete: false, rows: [] };
    const rows = [];
    for (const route of routes) {
      if (route.workspaceId !== scope.workspaceId || route.userId !== userId || route.deviceId !== scope.deviceId ||
          route.subscriptionPublicId !== args.subscriptionPublicId) return { ...snapshot, complete: false, rows: [] };
      const current = await claimTarget(ctx.db, scope.workspaceId, route.reminderPublicId, route.reminderRevision, route.occurrencePublicId);
      if (current.status !== "current" || triggerAt(current.occurrence) !== route.triggerAt ||
          current.occurrence.rolledOverAt !== undefined || (current.occurrence.state === "fired") !== (current.occurrence.firedAt !== undefined) ||
          await attemptForDevice(ctx.db, current.occurrence, scope.deviceId)) continue;
      const { state, firedBy } = current.occurrence;
      if (firedBy && state !== "fired") continue;
      rows.push({ publicId: route.occurrencePublicId, reminderRevision: route.reminderRevision, triggerAt: route.triggerAt,
        state: args.scheduleVersion === 2 && state === "fired" && firedBy === "deliveryWorker" ? "retain_armed" : state,
        dormant: false, route: "native" as const, routeRevision: route.revision });
    }
    return { ...snapshot, complete: true, rows };
  },
});
