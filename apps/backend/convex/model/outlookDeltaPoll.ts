import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { pollScope } from "../outlookSync";
import { mapGraphDelta } from "./outlookDelta";
import { deferQueuedRead } from "./integrationCadenceJobs";
import { openProviderTokens } from "./providerTokens";

type Response = { kind: "page"; graphPage: unknown } | { kind: "error"; status: number; code?: string; retryAfterMs?: number };
export type ReadOutlookDelta = (request: { method: "GET"; url: string; redirect: "error";
  headers: { Prefer: "odata.maxpagesize=50" } }, accessToken: string) => Promise<Response>;
type Failure = { kind: "unauthorized" | "transient" } | { kind: "rate_limited"; retryAfterMs?: number };
export type PollFailureResult = { state: Failure["kind"]; revision: number };
type DeltaPollResult = PollFailureResult | { state: "deferred" | "exhausted" | "resync_required"; retryAt: number | null } |
  { state: "resync_required"; revision: number } | { state: "applied"; revision: number; hasNextPage: boolean };

export function retryOutcome(response: Extract<Response, { kind: "error" }>): Failure {
  if (response.status === 401) return { kind: "unauthorized" };
  if (response.status === 429) {
    const delay = response.retryAfterMs;
    if (delay === undefined || (Number.isSafeInteger(delay) && delay >= 0 && Number.isSafeInteger(Date.now() + delay))) {
      return { kind: "rate_limited", retryAfterMs: delay };
    }
  }
  return { kind: "transient" };
}

export function invalidSourceChange(error: unknown) {
  if (!(error instanceof ConvexError)) return false;
  const code = typeof error.data === "string" ? error.data : error.data?.code;
  return ["OUTLOOK_SOURCE_VERSION_CONFLICT", "OUTLOOK_CURSOR_LOOP", "OUTLOOK_REMOVAL_VERSION_UNKNOWN",
    "INVALID_OUTLOOK_INTERVAL", "INVALID_OUTLOOK_EVENT", "INVALID_OUTLOOK_METADATA",
    "INVALID_ARGUMENT", "OUTLOOK_SNAPSHOT_AMBIGUOUS"].includes(code);
}

export async function readDeltaPage(read: ReadOutlookDelta, url: string, accessToken: string): Promise<Response | null> {
  try {
    return await read({ url, method: "GET", redirect: "error", headers: { Prefer: "odata.maxpagesize=50" } }, accessToken);
  } catch {
    return null;
  }
}

export function defineOutlookDeltaPoll(read: ReadOutlookDelta) {
  return internalAction({
    args: pollScope,
    handler: async (ctx, scope): Promise<DeltaPollResult> => {
      const prepared = await ctx.runQuery(internal.outlookSync.preparePoll, scope);
      if (prepared.state !== "ready") return { state: prepared.state, retryAt: prepared.retryAt };
      if (prepared.usageCheck) {
        const retryAt = await deferQueuedRead(ctx, prepared.usageCheck, scope.expectedCheckpointRevision);
        if (retryAt !== null) return { state: "deferred", retryAt };
      }
      const { url, cursor, envelope, binding, viewWindow } = prepared;
      const { calendarId, accountId, workspaceId, connectionId, expectedConnectionRevision, expectedCheckpointRevision } = scope;
      const address = { workspaceId, connectionId, expectedConnectionRevision, expectedCheckpointRevision,
        scopeId: calendarId, stream: "calendar_events" as const, outlookWindow: viewWindow };
      const recordFailure = async (outcome: Failure) => {
        const { revision } = await ctx.runMutation(internal.integrationSync.record, { ...address, outcome });
        return { state: outcome.kind, revision };
      };
      const tokens = await openProviderTokens(binding, envelope.revision, envelope);
      if (tokens.expiresAt !== undefined && tokens.expiresAt <= Date.now()) return recordFailure({ kind: "unauthorized" });
      const response = await readDeltaPage(read, url, tokens.accessToken);
      if (response?.kind === "error") {
        if (cursor !== null && response.status === 410 && typeof response.code === "string" &&
            response.code.toLowerCase() === "syncstatenotfound") {
          const { revision } = await ctx.runMutation(internal.integrationSync.expireOutlookCursor, { ...address, requestCursor: cursor, accountId });
          return { state: "resync_required", revision };
        }
        return recordFailure(retryOutcome(response));
      }
      if (response?.kind !== "page") return recordFailure({ kind: "transient" });
      let page: ReturnType<typeof mapGraphDelta>;
      try {
        page = mapGraphDelta(response.graphPage, calendarId, scope.primaryCalendarId, binding.metadataPolicy === "minimal");
      } catch {
        return recordFailure({ kind: "transient" });
      }
      try {
        const result = await ctx.runMutation(internal.outlookSync.applyMappedDelta, { ...scope, viewWindow, requestCursor: cursor, ...page });
        return { state: "applied", revision: result.checkpointRevision, hasNextPage: page.next };
      } catch (error) {
        if (invalidSourceChange(error)) return recordFailure({ kind: "transient" });
        throw error;
      }
    },
  });
}
