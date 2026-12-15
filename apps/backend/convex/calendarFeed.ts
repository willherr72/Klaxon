import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { storeProviderCredential } from "./integrationSecrets";
import { authorize, requireSessionUser } from "./model/access";
import { accountSource, feedAccountId, feedHeader, feedSource, normalizeFeedUrl } from "./model/calendarFeedParse";
import { readFeed } from "./model/calendarFeedHttp";
import {
  applyFeedInstances, feedCheckpoint, feedInstance, intervalMs, readableFeed, refreshNowSpacingMs, scheduleFeedRead,
  windowAheadMs, windowBackMs,
} from "./model/calendarFeedStore";
import { consentPolicy } from "./model/connectionPolicy";
import { normalizeOperationId, runOperation } from "./model/operations";
import { sealProviderTokens } from "./model/providerTokens";
import { workspaceId } from "./model/values";

/**
 * Google or Outlook calendars through a private iCal address. The owner pastes Google's "Secret address in iCal
 * format" or an Outlook calendar's published ICS link; it is sealed like any provider token and read every 15 minutes
 * into the shared calendar event store.
 */

type Connection = Doc<"integrationConnections">;
const liveStates = ["active", "reauthorization_required", "paused"] as const;
const scopes = ["calendar:read"];

function feedError(code: string): never {
  throw new ConvexError({ code });
}

async function owner(ctx: QueryCtx | MutationCtx, workspaceId: Id<"workspaces">) {
  const userId = requireSessionUser(await getAuthUserId(ctx));
  const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
  if (workspace.ownerId !== userId) feedError("WORKSPACE_UNAVAILABLE");
  return { workspace, userId };
}

function binding(row: Connection) {
  const { _id, workspaceId, userId, provider, accountId, requestedScopes, scopeIds, metadataPolicy } = row;
  return { _id, workspaceId, userId, provider, accountId, requestedScopes, scopeIds, metadataPolicy };
}

/** Refuses a caller who cannot manage the workspace before the feed address is fetched. */
export const gate = internalQuery({
  args: { workspaceId },
  returns: v.null(),
  handler: async (ctx, { workspaceId }) => {
    await owner(ctx, workspaceId);
    return null;
  },
});

/** The owner's connection for this calendar, created on first connect and reused after a key reset. */
export const prepareConnection = internalMutation({
  args: { workspaceId, operationId: v.string(), accountId: v.string(), label: v.optional(v.string()) },
  handler: async (ctx, { workspaceId, operationId, accountId, label }) => {
    const { workspace, userId } = await owner(ctx, workspaceId);
    const rows = await Promise.all(liveStates.map(state => ctx.db.query("integrationConnections")
      .withIndex("by_workspace_user_provider_account_state", q => q.eq("workspaceId", workspaceId).eq("userId", userId)
        .eq("provider", "ical").eq("accountId", accountId).eq("state", state)).first()));
    let row = rows.find(Boolean) ?? null;
    if (row?.state === "paused") feedError("CALENDAR_FEED_PAUSED");
    if (!row) {
      const policy = consentPolicy("ical", accountId, ["feed"], scopes);
      const created = await runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app",
        action: "connection.consent", operationId, input: { provider: "ical", ...policy } }, async ({ db, now }) => {
        const publicId = crypto.randomUUID();
        const id = await db.insert("integrationConnections", { workspaceId, userId, provider: "ical", ...policy, label,
          publicId, state: "reauthorization_required", createdAt: now, updatedAt: now, revision: 1 });
        return { target: { kind: "connection", id }, targetPublicId: publicId, revision: 1 };
      });
      row = await ctx.db.query("integrationConnections").withIndex("by_workspace_public_id", q =>
        q.eq("workspaceId", workspaceId).eq("publicId", created.targetPublicId)).unique();
    }
    if (!row) feedError("CALENDAR_FEED_UNAVAILABLE");
    const secret = await ctx.db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", row._id)).unique();
    return { publicId: row.publicId, revision: row.revision, secretRevision: secret?.revision ?? 0, binding: binding(row) };
  },
});

export const finishConnection = internalMutation({
  args: { workspaceId, publicId: v.string(), expectedRevision: v.number(), expectedSecretRevision: v.number(),
    iv: v.string(), sealed: v.string(), label: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { userId } = await owner(ctx, args.workspaceId);
    const row = await ctx.db.query("integrationConnections").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", args.workspaceId).eq("publicId", args.publicId)).unique();
    if (!row || row.userId !== userId || row.provider !== "ical") feedError("CALENDAR_FEED_UNAVAILABLE");
    await storeProviderCredential(ctx, { workspaceId: args.workspaceId, connectionId: row._id,
      expectedConnectionRevision: args.expectedRevision, expectedSecretRevision: args.expectedSecretRevision,
      provider: "ical", accountId: row.accountId, grantedScopes: scopes, iv: args.iv, sealed: args.sealed });
    const stored = (await ctx.db.get(row._id))!;
    if (args.label !== undefined && stored.label !== args.label) await ctx.db.patch(row._id, { label: args.label });
    await scheduleFeedRead(ctx, (await ctx.db.get(row._id))!, Date.now(), { failures: 0, lastError: undefined });
    return null;
  },
});

/** Connects a calendar by its private iCal address. Pasting a new address for the same calendar replaces the old one. */
export const connect = action({
  args: { workspaceId, operationId: v.string(), url: v.string() },
  returns: v.object({ publicId: v.string(), name: v.optional(v.string()) }),
  handler: async (ctx, { workspaceId, operationId, url }): Promise<{ publicId: string; name?: string }> => {
    if (!(await ctx.auth.getUserIdentity())) throw new ConvexError("UNAUTHENTICATED");
    normalizeOperationId(operationId);
    const address = normalizeFeedUrl(url);
    if (!address) feedError("CALENDAR_FEED_ADDRESS_INVALID");
    await ctx.runQuery(internal.calendarFeed.gate, { workspaceId });
    const read = await readFeed(address, { headerOnly: true });
    if (read.kind === "not_found" || read.kind === "rejected") feedError("CALENDAR_FEED_NOT_FOUND");
    if (read.kind === "not_calendar") feedError("CALENDAR_FEED_NOT_CALENDAR");
    if (read.kind !== "text") feedError("CALENDAR_FEED_UNREACHABLE");
    const header = feedHeader(read.text)?.name?.slice(0, 120);
    // Outlook calls every published calendar "Calendar", which says nothing about where it came from.
    const name = feedSource(address) === "outlook" && (!header || /^calendar$/i.test(header)) ? "Outlook calendar" : header;
    const accountId = await feedAccountId(address);
    const prepared = await ctx.runMutation(internal.calendarFeed.prepareConnection, { workspaceId, operationId, accountId, label: name });
    const envelope = await sealProviderTokens(prepared.binding, prepared.secretRevision + 1, { accessToken: address });
    await ctx.runMutation(internal.calendarFeed.finishConnection, { workspaceId, publicId: prepared.publicId,
      expectedRevision: prepared.revision, expectedSecretRevision: prepared.secretRevision, ...envelope, label: name });
    return { publicId: prepared.publicId, ...(name && { name }) };
  },
});

/** The owner's calendar feeds with their last read. The address itself never leaves the server. */
export const status = query({
  args: { workspaceId },
  handler: async (ctx, { workspaceId }) => {
    const { userId } = await owner(ctx, workspaceId);
    const rows = (await Promise.all(liveStates.map(state => ctx.db.query("integrationConnections")
      .withIndex("by_workspace_user_provider_state", q => q.eq("workspaceId", workspaceId).eq("userId", userId)
        .eq("provider", "ical").eq("state", state)).take(8)))).flat();
    return Promise.all(rows.map(async row => {
      const feed = (await feedCheckpoint(ctx.db, row))?.icalFeed;
      return { publicId: row.publicId, revision: row.revision, state: row.state, label: row.label, source: accountSource(row.accountId),
        lastSuccessAt: feed?.lastSuccessAt ?? null, lastErrorAt: feed?.lastErrorAt ?? null, lastError: feed?.lastError ?? null,
        nextAt: feed?.nextAt ?? null, eventCount: feed?.eventCount ?? null, truncated: feed?.truncated ?? false };
    }));
  },
});

/** Reads the feed now unless it was read in the last minute. */
export const refreshNow = mutation({
  args: { workspaceId, publicId: v.string() },
  returns: v.object({ queued: v.boolean() }),
  handler: async (ctx, { workspaceId, publicId }) => {
    const { userId } = await owner(ctx, workspaceId);
    const row = await ctx.db.query("integrationConnections").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique();
    if (!row || row.userId !== userId || row.provider !== "ical") feedError("CALENDAR_FEED_UNAVAILABLE");
    if (!await readableFeed(ctx.db, row)) feedError("CALENDAR_FEED_UNAVAILABLE");
    const feed = (await feedCheckpoint(ctx.db, row))?.icalFeed;
    const now = Date.now();
    if (feed?.lastRunAt !== undefined && now - feed.lastRunAt < refreshNowSpacingMs) return { queued: false };
    if (feed?.nextAt !== undefined && feed.nextAt <= now + 5_000) return { queued: false };
    await scheduleFeedRead(ctx, row, now);
    return { queued: true };
  },
});

async function scheduled(ctx: MutationCtx, checkpointId: Id<"syncCheckpoints">, connectionRevision: number) {
  const row = await ctx.db.get(checkpointId);
  const connection = row && await ctx.db.get(row.connectionId);
  if (!row?.icalFeed || !connection || connection.revision !== connectionRevision || row.icalFeed.connectionRevision !== connectionRevision) return;
  const secret = await readableFeed(ctx.db, connection);
  if (!secret) return;
  return { row, connection, secret };
}

/** Called by the scheduled read: the sealed address and the window, if the connection may still be read. */
export const begin = internalMutation({
  args: { checkpointId: v.id("syncCheckpoints"), connectionRevision: v.number() },
  handler: async (ctx, { checkpointId, connectionRevision }) => {
    const current = await scheduled(ctx, checkpointId, connectionRevision);
    if (!current) return null;
    const now = Date.now();
    await ctx.db.patch(checkpointId, { icalFeed: { ...current.row.icalFeed!, lastRunAt: now, jobId: undefined, nextAt: undefined } });
    return { binding: binding(current.connection), envelope: { iv: current.secret.iv, sealed: current.secret.sealed },
      secretRevision: current.secret.revision, window: { startAt: now - windowBackMs, endAt: now + windowAheadMs } };
  },
});

export const apply = internalMutation({
  args: { checkpointId: v.id("syncCheckpoints"), connectionRevision: v.number(), window: v.object({ startAt: v.number(), endAt: v.number() }),
    instances: v.array(feedInstance), truncated: v.boolean(), contentHash: v.optional(v.string()) },
  handler: async (ctx, { checkpointId, connectionRevision, window, instances, truncated, contentHash }) => {
    const current = await scheduled(ctx, checkpointId, connectionRevision);
    if (!current) return null;
    const feed = current.row.icalFeed!;
    // Most reads return exactly what was last written. Comparing every stored event again would read the
    // whole calendar each time, so an identical fingerprint under the same connection revision skips it.
    // An event leaving or entering the window changes the instances, and with them the fingerprint.
    const sameRevision = feed.appliedRevision === connectionRevision;
    const unchanged = sameRevision && contentHash !== undefined && feed.appliedHash === contentHash;
    const { written, bucketHashes } = unchanged ? { written: 0, bucketHashes: feed.bucketHashes }
      : await applyFeedInstances(ctx, current.connection, window, instances, sameRevision ? feed.bucketHashes : undefined);
    const now = Date.now();
    await scheduleFeedRead(ctx, current.connection, now + intervalMs, { lastSuccessAt: now, lastError: undefined, lastErrorAt: undefined,
      failures: 0, eventCount: instances.length, truncated: truncated ? true : undefined,
      bucketHashes, appliedHash: contentHash, appliedRevision: contentHash === undefined ? undefined : connectionRevision }, current.row);
    return { written };
  },
});

/** Records a failed read and tries again later: 15 minutes, doubling to at most 6 hours. */
export const fail = internalMutation({
  args: { checkpointId: v.id("syncCheckpoints"), connectionRevision: v.number(),
    error: v.union(v.literal("not_found"), v.literal("rejected"), v.literal("too_large"), v.literal("not_calendar"),
      v.literal("transient"), v.literal("unreadable")) },
  handler: async (ctx, { checkpointId, connectionRevision, error }) => {
    const current = await scheduled(ctx, checkpointId, connectionRevision);
    if (!current) return null;
    const failures = (current.row.icalFeed?.failures ?? 0) + 1;
    const now = Date.now();
    const delay = Math.min(intervalMs * 2 ** Math.min(failures - 1, 5), 6 * 3_600_000);
    await scheduleFeedRead(ctx, current.connection, now + delay, { lastError: error, lastErrorAt: now, failures }, current.row);
    return null;
  },
});
