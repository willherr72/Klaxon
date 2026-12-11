import { scheduleFeedRead, stopFeedReads } from "./model/calendarFeedStore";
import { accountSource } from "./model/calendarFeedParse";
import { getAuthUserId } from "@convex-dev/auth/server";
import { makeFunctionReference, paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { canInspectOutlook, consentPolicy, providerTitleDigest, validGrantedScopes } from "./model/connectionPolicy";
import { requireExpectedRevision, runOperation } from "./model/operations";
import { boundedPage } from "./model/pagination";
import { checkPublicId } from "./model/taskDomain";
import { checkpointHealth } from "./integrationSync";
import { preferenceRow } from "./model/calendarStore";
import { cancelPendingOutlookWindow, listOutlookCalendars, queueOutlookRefresh,
  setCalendarCadence, stopConnectionCadences, wakeCalendarCadence } from "./model/outlookRefresh";
import { cadenceIntervalHours, hourlyIntervalHours } from "./model/integrations";
import { automaticImportsDeferred, importCheckpoints } from "./model/integrationCadenceJobs";
import { configuredOutlookTenant } from "./model/outlookOAuth";
import { authorizationProviders } from "./model/providerAuthorizationProof";
import { listLinearTeams, queueLinearRefresh, selectedLinearTeams, setTeamCadence, stopLinearCadences, wakeTeamCadence } from "./model/linearRefresh";
import { revokeLinearWebhook } from "./model/linearWebhookBinding";
import { listGithubRepositories, selectedGithubRepositories, setRepositoryCadence, stopGithubCadences, wakeRepositoryCadence } from "./model/githubCadence";

const workspaceArg = { workspaceId: v.id("workspaces") };
const target = { ...workspaceArg, publicId: v.string() };
const write = { ...target, operationId: v.string(), expectedRevision: v.number() };
const liveStates = ["active", "paused", "reauthorization_required"] as const;
type Connection = Doc<"integrationConnections">;

async function owner(ctx: QueryCtx | MutationCtx, workspaceId: Id<"workspaces">) {
  const userId = requireSessionUser(await getAuthUserId(ctx));
  const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
  return { workspace, userId };
}

export async function owned(ctx: QueryCtx | MutationCtx, workspaceId: Id<"workspaces">, publicId: string) {
  const access = await owner(ctx, workspaceId);
  checkPublicId(publicId);
  const connection = await ctx.db.query("integrationConnections").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique();
  if (!connection || connection.userId !== access.userId) throw new ConvexError({ code: "CONNECTION_UNAVAILABLE" });
  return { ...access, connection };
}

function summary(row: Connection) {
  const requested = row.requestedScopes;
  return { publicId: row.publicId, revision: row.revision, provider: row.provider, state: row.state,
    resourceCount: row.scopeIds.length, metadataPolicy: row.metadataPolicy,
    requestedScopes: validGrantedScopes(row.provider, requested, requested) ? requested : [],
    grantedScopes: validGrantedScopes(row.provider, requested, row.grantedScopes) ? row.grantedScopes : [],
    purgeComplete: row.purgeComplete === true, updatedAt: row.updatedAt,
    ...(row.provider === "ical" && row.state !== "disconnected" && { feed: accountSource(row.accountId) }) };
}

export const list = query({
  args: { ...workspaceArg, paginationOpts: paginationOptsValidator },
  handler: async (ctx, { workspaceId, paginationOpts }) => {
    const { userId } = await owner(ctx, workspaceId);
    const rows = await ctx.db.query("integrationConnections").withIndex("by_workspace_user", q =>
      q.eq("workspaceId", workspaceId).eq("userId", userId)).paginate(boundedPage(paginationOpts));
    return { ...rows, page: rows.page.map(summary), ...(automaticImportsDeferred() && { automaticImportsDeferred: true as const }) };
  },
});

export const get = query({
  args: target,
  handler: async (ctx, args) => summary((await owned(ctx, args.workspaceId, args.publicId)).connection),
});

export const consentDetails = query({
  args: target,
  returns: v.union(v.null(), v.object({
    accountId: v.string(), scopeIds: v.array(v.string()), requestedScopes: v.array(v.string()),
    metadataPolicy: v.union(v.literal("minimal"), v.literal("busy_only")),
  })),
  handler: async (ctx, { workspaceId, publicId }) => {
    const { connection } = await owned(ctx, workspaceId, publicId);
    const { provider, accountId, scopeIds, requestedScopes, metadataPolicy } = connection;
    if (connection.state === "disconnected" || !requestedScopes || !metadataPolicy ||
        (provider !== "linear" && provider !== "outlook" && provider !== "github")) return null;
    try {
      return consentPolicy(provider, accountId, scopeIds, requestedScopes, metadataPolicy);
    } catch (error) {
      if (error instanceof ConvexError && error.data?.code === "INVALID_CONNECTION_CONSENT") return null;
      throw error;
    }
  },
});

export const linearTeams = query({
  args: target,
  handler: async (ctx, { workspaceId, publicId }) => {
    const { connection } = await owned(ctx, workspaceId, publicId);
    return listLinearTeams(ctx.db, connection, Date.now());
  },
});

const linearWrite = { ...write, teamId: v.string(), expectedCheckpointRevision: v.number() };

async function ownedLinearTeam(ctx: MutationCtx, workspaceId: Id<"workspaces">, publicId: string, teamId: string) {
  const access = await owned(ctx, workspaceId, publicId);
  if (access.connection.state !== "active" || !(await selectedLinearTeams(ctx.db, access.connection)).includes(teamId)) {
    throw new ConvexError("LINEAR_REFRESH_UNAVAILABLE");
  }
  return access;
}

export const refreshLinearTeam = mutation({
  args: linearWrite,
  handler: async (ctx, { workspaceId, publicId, operationId, expectedRevision, teamId, expectedCheckpointRevision }) => {
    const { workspace, userId, connection } = await ownedLinearTeam(ctx, workspaceId, publicId, teamId);
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection.refreshLinearTeam",
      targetPublicId: publicId, operationId, expectedRevision, input: { teamId, expectedCheckpointRevision } }, async ({ now }) => {
      requireExpectedRevision(expectedRevision, connection.revision);
      await queueLinearRefresh(ctx, connection, teamId, expectedCheckpointRevision, now);
      return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision, revision: expectedRevision };
    });
  },
});

export const setLinearCadence = mutation({
  args: { ...linearWrite, expectedCadenceRevision: v.number(), intervalHours: hourlyIntervalHours },
  handler: async (ctx, { workspaceId, publicId, operationId, expectedRevision, teamId, expectedCheckpointRevision, expectedCadenceRevision, intervalHours }) => {
    const { workspace, userId, connection } = await ownedLinearTeam(ctx, workspaceId, publicId, teamId);
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection.setLinearCadence",
      targetPublicId: publicId, operationId, expectedRevision, input: { teamId, expectedCheckpointRevision, expectedCadenceRevision, intervalHours } }, async ({ now }) => {
      requireExpectedRevision(expectedRevision, connection.revision);
      await setTeamCadence(ctx, connection, teamId, expectedCheckpointRevision, expectedCadenceRevision, intervalHours, now);
      return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision, revision: expectedRevision };
    });
  },
});

export const wakeLinearCadence = internalMutation({
  args: { checkpointId: v.id("syncCheckpoints"), cadenceRevision: v.number(), dueAt: v.number() },
  handler: async (ctx, { checkpointId, cadenceRevision, dueAt }): Promise<void> => wakeTeamCadence(ctx, checkpointId, cadenceRevision, dueAt),
});

export const githubRepositories = query({
  args: target,
  handler: async (ctx, { workspaceId, publicId }) => {
    const { connection } = await owned(ctx, workspaceId, publicId);
    return listGithubRepositories(ctx.db, connection, Date.now());
  },
});

export const setGithubCadence = mutation({
  args: { ...write, repository: v.string(), expectedCheckpointRevision: v.number(), expectedCadenceRevision: v.number(),
    intervalHours: cadenceIntervalHours },
  handler: async (ctx, { workspaceId, publicId, operationId, expectedRevision, ...input }) => {
    const { workspace, userId, connection } = await owned(ctx, workspaceId, publicId);
    const { repository, expectedCheckpointRevision, expectedCadenceRevision, intervalHours } = input;
    if (connection.state !== "active" || !(await selectedGithubRepositories(ctx.db, connection)).includes(repository)) {
      throw new ConvexError("GITHUB_REFRESH_UNAVAILABLE");
    }
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection.setGithubCadence",
      targetPublicId: publicId, operationId, expectedRevision, input }, async () => {
      requireExpectedRevision(expectedRevision, connection.revision);
      await setRepositoryCadence(ctx, connection, repository, expectedCheckpointRevision, expectedCadenceRevision, intervalHours);
      return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision, revision: expectedRevision };
    });
  },
});

export const wakeGithubCadence = internalMutation({
  args: { checkpointId: v.id("syncCheckpoints"), cadenceRevision: v.number(), dueAt: v.number() },
  handler: async (ctx, { checkpointId, cadenceRevision, dueAt }): Promise<void> => wakeRepositoryCadence(ctx, checkpointId, cadenceRevision, dueAt),
});

export const outlookCalendars = query({
  args: target,
  handler: async (ctx, args) => {
    const { connection } = await owned(ctx, args.workspaceId, args.publicId);
    return listOutlookCalendars(ctx.db, connection, Date.now());
  },
});

const outlookWrite = { ...write, calendarId: v.string(), expectedCheckpointRevision: v.number() };

async function ownedOutlookCalendar(ctx: MutationCtx, workspaceId: Id<"workspaces">, publicId: string, calendarId: string) {
  const access = await owned(ctx, workspaceId, publicId);
  const { connection } = access;
  if (connection.state !== "active" || !connection.scopeIds.includes(calendarId) || !await canInspectOutlook(ctx.db, connection)) {
    throw new ConvexError("OUTLOOK_REFRESH_UNAVAILABLE");
  }
  return access;
}

export const refreshOutlook = mutation({
  args: { ...outlookWrite, advanceWindow: v.optional(v.literal(true)) },
  handler: async (ctx, { workspaceId, publicId, operationId, expectedRevision, calendarId, expectedCheckpointRevision, advanceWindow }) => {
    const { workspace, userId, connection } = await ownedOutlookCalendar(ctx, workspaceId, publicId, calendarId);
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection.refreshOutlook",
      targetPublicId: publicId, operationId, expectedRevision, input: { calendarId, expectedCheckpointRevision, ...(advanceWindow && { advanceWindow }) } }, async ({ now }) => {
      requireExpectedRevision(expectedRevision, connection.revision);
      await queueOutlookRefresh(ctx, connection, calendarId, expectedCheckpointRevision, now, advanceWindow);
      return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision, revision: expectedRevision };
    });
  },
});

export const cancelOutlookWindow = mutation({
  args: outlookWrite,
  handler: async (ctx, { workspaceId, publicId, operationId, expectedRevision, calendarId, expectedCheckpointRevision }) => {
    const { workspace, userId, connection } = await ownedOutlookCalendar(ctx, workspaceId, publicId, calendarId);
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection.cancelOutlookWindow",
      targetPublicId: publicId, operationId, expectedRevision, input: { calendarId, expectedCheckpointRevision } }, async ({ now }) => {
      requireExpectedRevision(expectedRevision, connection.revision);
      await cancelPendingOutlookWindow(ctx, connection, calendarId, expectedCheckpointRevision, now);
      return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision, revision: expectedRevision };
    });
  },
});

export const setOutlookCadence = mutation({
  args: { ...outlookWrite, expectedCadenceRevision: v.number(), intervalHours: hourlyIntervalHours },
  handler: async (ctx, { workspaceId, publicId, operationId, expectedRevision, calendarId, expectedCheckpointRevision, expectedCadenceRevision, intervalHours }) => {
    const { workspace, userId, connection } = await ownedOutlookCalendar(ctx, workspaceId, publicId, calendarId);
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection.setOutlookCadence",
      targetPublicId: publicId, operationId, expectedRevision, input: { calendarId, expectedCheckpointRevision, expectedCadenceRevision, intervalHours } }, async ({ now }) => {
      requireExpectedRevision(expectedRevision, connection.revision);
      await setCalendarCadence(ctx, connection, calendarId, expectedCheckpointRevision, expectedCadenceRevision, intervalHours, now);
      return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision, revision: expectedRevision };
    });
  },
});

export const wakeOutlookCadence = internalMutation({
  args: { checkpointId: v.id("syncCheckpoints"), cadenceRevision: v.number(), dueAt: v.number() },
  handler: async (ctx, { checkpointId, cadenceRevision, dueAt }): Promise<void> => wakeCalendarCadence(ctx, checkpointId, cadenceRevision, dueAt),
});

export const checkpoints = query({
  args: { ...target, paginationOpts: paginationOptsValidator },
  handler: async (ctx, { workspaceId, publicId, paginationOpts }) => {
    const { connection } = await owned(ctx, workspaceId, publicId);
    const rows = await importCheckpoints(ctx.db, connection).paginate(boundedPage(paginationOpts));
    const now = Date.now();
    return { ...rows, page: rows.page.map(row => ({ publicId: row.publicId, revision: row.revision,
      ...checkpointHealth(row, now), lastSuccessAt: row.lastSuccessAt ?? null,
      lastErrorAt: row.lastErrorAt ?? null, hasError: row.lastError !== undefined })) };
  },
});

// A manual retry resets the exhausted budget. The adapter still owns the next fetch.
export const retry = mutation({
  args: { ...write, checkpointPublicId: v.string(), expectedCheckpointRevision: v.number() },
  handler: async (ctx, { workspaceId, publicId, operationId, expectedRevision, checkpointPublicId, expectedCheckpointRevision }) => {
    const { workspace, userId, connection } = await owned(ctx, workspaceId, publicId);
    checkPublicId(checkpointPublicId);
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection.retry",
      targetPublicId: publicId, operationId, expectedRevision, input: { checkpointPublicId, expectedCheckpointRevision } },
    async ({ db, now }) => {
      requireExpectedRevision(expectedRevision, connection.revision);
      const row = await db.query("syncCheckpoints").withIndex("by_workspace_public_id", q =>
        q.eq("workspaceId", workspaceId).eq("publicId", checkpointPublicId)).unique();
      if (!row || row.connectionId !== connection._id) throw new ConvexError("CHECKPOINT_UNAVAILABLE");
      const separator = row.stream.indexOf(":");
      if (separator < 1) throw new ConvexError("CHECKPOINT_UNAVAILABLE");
      await ctx.runMutation(makeFunctionReference<"mutation">("integrationSync:retry"), { workspaceId, connectionId: connection._id,
        expectedConnectionRevision: expectedRevision, expectedCheckpointRevision, stream: row.stream.slice(0, separator),
        scopeId: row.stream.slice(separator + 1) });
      const revision = expectedRevision + 1;
      await db.patch(connection._id, { revision, updatedAt: now });
      return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision, revision };
    });
  },
});

export const consent = mutation({
  args: { ...workspaceArg, operationId: v.string(), provider: v.union(v.literal("linear"), v.literal("outlook"), v.literal("github")),
    accountId: v.string(), scopeIds: v.array(v.string()), requestedScopes: v.array(v.string()),
    metadataPolicy: v.optional(v.union(v.literal("minimal"), v.literal("busy_only"))) },
  handler: async (ctx, { workspaceId, operationId, provider, accountId, scopeIds, requestedScopes, metadataPolicy }) => {
    const { workspace, userId } = await owner(ctx, workspaceId);
    // A new connection only reads. Linear write access is granted later, with the key, when the owner turns on status sync.
    if (requestedScopes.includes("write")) throw new ConvexError({ code: "INVALID_CONNECTION_CONSENT" });
    const policy = consentPolicy(provider, accountId, scopeIds, requestedScopes, metadataPolicy);
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app",
      action: "connection.consent", operationId, input: { provider, ...policy } }, async ({ db, now }) => {
      const existing = await Promise.all(liveStates.map(state => db.query("integrationConnections")
        .withIndex("by_workspace_user_provider_account_state", q => q.eq("workspaceId", workspaceId).eq("userId", userId).eq("provider", provider)
          .eq("accountId", accountId).eq("state", state)).first()));
      if (existing.some(Boolean)) throw new ConvexError({ code: "CONNECTION_EXISTS" });
      const publicId = crypto.randomUUID();
      const outlookTenantId = provider === "outlook" ? configuredOutlookTenant() : undefined;
      const id = await db.insert("integrationConnections", { workspaceId, userId, provider, ...policy,
        outlookTenantId, publicId, state: "reauthorization_required", createdAt: now, updatedAt: now, revision: 1 });
      return { target: { kind: "connection", id }, targetPublicId: publicId, revision: 1 };
    });
  },
});

// A repeated purge command removes at most one indexed page from each dataset.
// Detached user references retain their URL; source-owned mirrors and cached provider fields are removed.
async function purgeMetadata(ctx: MutationCtx, row: Connection, now: number) {
  const max = 32;
  const [events, links, checkpoints, issues, meetings, pullRequests, refreshJobs, discovered, statusPushes] = await Promise.all([
    ctx.db.query("calendarEvents").withIndex("by_workspace_connection_external_id", q =>
      q.eq("workspaceId", row.workspaceId).eq("connectionId", row._id)).take(max + 1),
    ctx.db.query("externalLinks").withIndex("by_workspace_connection_external_id", q =>
      q.eq("workspaceId", row.workspaceId).eq("connectionId", row._id)).take(max + 1),
    ctx.db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q =>
      q.eq("workspaceId", row.workspaceId).eq("connectionId", row._id)).take(max + 1),
    ctx.db.query("linearIssueVersions").withIndex("by_workspace_connection_issue", q =>
      q.eq("workspaceId", row.workspaceId).eq("connectionId", row._id)).take(max + 1),
    ctx.db.query("outlookEventVersions").withIndex("by_workspace_connection_calendar_event", q =>
      q.eq("workspaceId", row.workspaceId).eq("connectionId", row._id)).take(max + 1),
    ctx.db.query("externalLinks").withIndex("by_workspace_github_connection", q =>
      q.eq("workspaceId", row.workspaceId).eq("githubPullRequest.connectionId", row._id)).take(max + 1),
    row.provider === "github" ? ctx.db.query("externalLinks").withIndex("by_workspace_github_refresh_connection", q =>
      q.eq("workspaceId", row.workspaceId).eq("githubRefreshJob.connectionId", row._id)).take(max + 1) : [],
    row.provider === "github" ? ctx.db.query("githubDiscoveredPullRequests").withIndex("by_workspace_connection", q =>
      q.eq("workspaceId", row.workspaceId).eq("connectionId", row._id)).take(max + 1) : [],
    row.provider === "linear" ? ctx.db.query("linearStatusPushes").withIndex("by_workspace_connection_updated", q =>
      q.eq("workspaceId", row.workspaceId).eq("connectionId", row._id)).take(max + 1) : [],
  ]);
  // A queued push finds its row gone and stops.
  for (const push of statusPushes.slice(0, max)) await ctx.db.delete(push._id);
  for (const event of events.slice(0, max)) await ctx.db.delete(event._id);
  for (const checkpoint of checkpoints.slice(0, max)) await ctx.db.delete(checkpoint._id);
  for (const issue of issues.slice(0, max)) await ctx.db.delete(issue._id);
  for (const meeting of meetings.slice(0, max)) await ctx.db.delete(meeting._id);
  for (const seen of discovered.slice(0, max)) {
    // Discovered PR tasks carry only plain reference links, so the link pass below never reaches them.
    const task = seen.taskId && await ctx.db.get(seen.taskId);
    if (task && task.workspaceId === row.workspaceId && task.source?.kind === "integration" && task.source.connectionId === row._id) {
      await ctx.db.patch(task._id, { source: { kind: "manual" }, updatedAt: now, revision: task.revision + 1 });
    }
    await ctx.db.delete(seen._id);
  }
  const preferences = await preferenceRow(ctx.db, row.workspaceId, row.userId);
  if (preferences?.importFilters.some(filter => filter.connectionId === row._id)) {
    await ctx.db.patch(preferences._id, { importFilters: preferences.importFilters.filter(filter => filter.connectionId !== row._id),
      updatedAt: now, revision: preferences.revision + 1 });
  }
  for (const link of pullRequests.slice(0, max)) await ctx.db.patch(link._id, {
    githubPullRequest: undefined, revision: link.revision + 1, updatedAt: now,
  });
  for (const link of refreshJobs.slice(0, max)) await ctx.db.patch(link._id, {githubRefreshJob: undefined});
  for (const link of links.slice(0, max)) {
    if (link.relationship === "managed_mirror") {
      const task = await ctx.db.get(link.taskId);
      if (task?.workspaceId === row.workspaceId && task.source?.kind === "integration" && task.source.connectionId === row._id) {
        const importedTitle = link.importedTaskTitleDigest && link.importedTaskTitleDigest === await providerTitleDigest(task.title);
        await ctx.db.patch(task._id, { source: { kind: "manual" }, title: importedTitle ? "Imported task" : task.title,
          updatedAt: now, revision: task.revision + 1 });
      }
      await ctx.db.delete(link._id);
    } else await ctx.db.patch(link._id, { connectionId: undefined, cached: undefined, refreshedAt: undefined,
      revision: link.revision + 1, updatedAt: now });
  }
  return [events, links, checkpoints, issues, meetings, pullRequests, refreshJobs, discovered, statusPushes]
    .every(page => page.length <= max);
}

function transition(action: "pause" | "resume" | "disconnect" | "purgePage") {
  return mutation({
    args: write,
    handler: async (ctx, { workspaceId, publicId, operationId, expectedRevision }) => {
      const { workspace, userId, connection } = await owned(ctx, workspaceId, publicId);
      return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection." + action,
        targetPublicId: publicId, operationId, expectedRevision, input: {} }, async ({ db, now }) => {
        requireExpectedRevision(expectedRevision, connection.revision);
        const revision = expectedRevision + 1;
        let patch: Partial<Connection>;
        const invalidState = () => new ConvexError({ code: "CONNECTION_STATE_CONFLICT" });
        switch (action) {
          case "pause":
            if (connection.state !== "active") throw invalidState();
            patch = { state: "paused" };
            break;
          case "resume": {
            const secret = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", connection._id)).unique();
            if (connection.state !== "paused" || !secret || secret._id !== connection.secretRef ||
                !validGrantedScopes(connection.provider, connection.requestedScopes, connection.grantedScopes)) throw invalidState();
            // Resuming authorizes another read. Each Outlook calendar must
            // confirm its own saved position after the interval spent paused.
            patch = { state: "active", ...(connection.provider === "outlook" && { outlookAuthorizationRevision: revision }) };
            break;
          }
          case "disconnect": {
            if (connection.state === "disconnected") throw invalidState();
            if (connection.provider === "linear") await revokeLinearWebhook(db, connection);
            const secret = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", connection._id)).unique();
            if (secret) await db.delete(secret._id);
            if (connection.provider === "linear" || connection.provider === "outlook" || connection.provider === "github") {
              const { table } = authorizationProviders[connection.provider];
              const attempt = await db.query(table).withIndex("by_connection", q => q.eq("connectionId", connection._id)).unique();
              if (attempt) await db.delete(attempt._id);
            }
            patch = { state: "disconnected", accountId: publicId, scopeIds: [], requestedScopes: undefined, grantedScopes: undefined,
              label: undefined, secretRef: undefined, githubRateLimitedUntil: undefined, purgeComplete: false,
              linearStatusSync: undefined, linearTeamNames: undefined };
            break;
          }
          case "purgePage":
            if (connection.state !== "disconnected" || connection.purgeComplete) throw invalidState();
            patch = { purgeComplete: await purgeMetadata(ctx, connection, now) };
            break;
        }
        if (action === "pause" || action === "disconnect") {
          if (connection.provider === "linear") await stopLinearCadences(ctx, connection);
          else if (connection.provider === "github") await stopGithubCadences(ctx, connection);
          else if (connection.provider === "ical") await stopFeedReads(ctx, connection);
          else await stopConnectionCadences(ctx, connection);
        }
        await db.patch(connection._id, { ...patch, updatedAt: now, revision });
        // A resumed calendar feed is read now and then every 15 minutes again.
        if (action === "resume" && connection.provider === "ical") await scheduleFeedRead(ctx, (await db.get(connection._id))!, now);
        return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision, revision };
      });
    },
  });
}

export const pause = transition("pause");
export const resume = transition("resume");
export const disconnect = transition("disconnect");
export const purgePage = transition("purgePage");
