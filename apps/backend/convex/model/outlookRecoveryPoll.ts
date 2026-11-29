import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { pollScope } from "../outlookSync";
import { initialGraphView, startGraphSnapshot } from "./outlookDelta";
import { deferQueuedRead } from "./integrationCadenceJobs";
import { invalidSourceChange, readDeltaPage, retryOutcome, type PollFailureResult, type ReadOutlookDelta } from "./outlookDeltaPoll";
import { openProviderTokens } from "./providerTokens";

type RecoveryPollResult = PollFailureResult | { state: "deferred" | "exhausted"; retryAt: number | null } |
  { state: "recovered"; revision: number; applied: number };

export function defineOutlookRecoveryPoll(read: ReadOutlookDelta) {
  return internalAction({
    args: pollScope,
    handler: async (ctx, scope): Promise<RecoveryPollResult> => {
      let prepared = await ctx.runQuery(internal.outlookSync.prepareRecoveryPoll, scope);
      if (prepared.state !== "ready") return prepared;
      const { viewWindow, expiredCursor } = prepared;
      const { calendarId, primaryCalendarId } = scope;
      const bound = { ...scope, viewWindow };
      const recordFailure = async (outcome: ReturnType<typeof retryOutcome>) => {
        const { revision } = await ctx.runMutation(internal.outlookSync.recordRecoveryFailure, { ...bound, outcome });
        return { state: outcome.kind, revision };
      };
      const append = startGraphSnapshot(calendarId, primaryCalendarId, expiredCursor, prepared.binding.metadataPolicy === "minimal");
      let url = initialGraphView(calendarId, viewWindow);
      for (;;) {
        if (prepared.usageCheck) {
          const retryAt = await deferQueuedRead(ctx, prepared.usageCheck, scope.expectedCheckpointRevision);
          if (retryAt !== null) return { state: "deferred", retryAt };
        }
        const { binding, envelope } = prepared;
        const tokens = await openProviderTokens(binding, envelope.revision, envelope);
        if (tokens.expiresAt !== undefined && tokens.expiresAt <= Date.now()) return recordFailure({ kind: "unauthorized" });
        const response = await readDeltaPage(read, url, tokens.accessToken);
        if (response?.kind === "error") return recordFailure(retryOutcome(response));
        if (response?.kind !== "page") return recordFailure({ kind: "transient" });
        let snapshot: ReturnType<typeof append>;
        try {
          snapshot = append(response.graphPage);
        } catch {
          return recordFailure({ kind: "transient" });
        }
        if (!snapshot.next) {
          try {
            const { applied, checkpointRevision } = await ctx.runMutation(internal.outlookSync.applyMappedReplacement,
              { ...bound, expiredCursor, cursor: snapshot.cursor, changes: snapshot.changes });
            return { state: "recovered", revision: checkpointRevision, applied };
          } catch (error) {
            if (invalidSourceChange(error)) return recordFailure({ kind: "transient" });
            throw error;
          }
        }
        url = snapshot.cursor;
        prepared = await ctx.runQuery(internal.outlookSync.prepareRecoveryPoll, bound);
        if (prepared.state !== "ready") return prepared;
      }
    },
  });
}
