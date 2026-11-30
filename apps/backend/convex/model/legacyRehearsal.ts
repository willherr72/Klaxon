import { convexToJson, jsonToConvex, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { authorize } from "./access";
import { expectedPublicId, legacyError, sourceTables, type LegacyArchive, type LegacyKind } from "./legacyImportFormat";
import { finishLegacyRun, materializeLegacyBatch, prepareLegacyRun, requireEmptyDestination, type Planned } from "./legacyImportStore";
import { runOperation } from "./operations";

type Job = Doc<"legacyRehearsals">;
type Writer = MutationCtx["db"];
type Reader = QueryCtx["db"];
const groupsPerBatch = 200;
// A single dependency group can be larger than the preferred storage part.
// Keep its encoded bytes together logically and split only their physical storage.
const bytesPerPart = 256 * 1024;

export const progressValidator = v.object({
  workspacePublicId: v.string(), runPublicId: v.string(), complete: v.boolean(),
  completedBatches: v.number(), totalBatches: v.number(),
});

export function progress(job: Job) {
  const { workspacePublicId, runPublicId, complete, completedBatches, totalBatches } = job;
  return { workspacePublicId, runPublicId, complete, completedBatches, totalBatches };
}

function stagingReceipt(db: Reader, sourceId: Id<"workspaces">, ownerId: Id<"users">, operationId: string) {
  return db.query("operationReceipts").withIndex("by_workspace_actor_operation", q =>
    q.eq("workspaceId", sourceId).eq("actorKey", `user:${ownerId}`).eq("operationId", operationId.toLowerCase())).unique();
}

async function loadJob(db: Reader, sourceId: Id<"workspaces">, ownerId: Id<"users">, operationId: string, forDiscard = false) {
  const job = await db.query("legacyRehearsals").withIndex("by_source_owner_operation", q =>
    q.eq("sourceWorkspaceId", sourceId).eq("ownerId", ownerId).eq("operationId", operationId.toLowerCase())).unique();
  if (!job) {
    if ((await stagingReceipt(db, sourceId, ownerId, operationId))?.discardedRehearsal) legacyError("LEGACY_IMPORT_DISCARDED");
    legacyError("LEGACY_IMPORT_WORKSPACE");
  }
  if (!forDiscard && job.cleanupStep !== undefined) legacyError("LEGACY_IMPORT_DISCARDED");
  const destination = await db.get("workspaces", job.destinationId);
  if (!destination?.legacyImport || destination.ownerId !== ownerId ||
      destination.publicId !== job.workspacePublicId) legacyError("LEGACY_IMPORT_WORKSPACE");
  if (job.complete) await authorize(db, job.destinationId, ownerId, "manage");
  return job;
}

export async function beginLegacyRehearsal(db: Writer, source: Doc<"workspaces">, ownerId: Id<"users">,
  operationId: string, requestedZone: string, archive: LegacyArchive) {
  await runOperation(db, { workspace: source, actor: { kind: "user", userId: ownerId }, origin: "import",
    action: "legacy_import.begin_rehearsal", operationId, input: { archiveHash: archive.archiveHash, timezone: requestedZone },
  }, async ({ now }) => {
    const workspacePublicId = crypto.randomUUID();
    const destinationId = await db.insert("workspaces", {
      ownerId, publicId: workspacePublicId, legacyImport: true, name: "Legacy import rehearsal",
      revision: 1, createdAt: now, updatedAt: now,
    });
    const { runId, runPublicId, plan, counts, issues } = await prepareLegacyRun(db, destinationId, archive, now);
    const totalBatches = Math.max(1, Math.ceil(plan.length / groupsPerBatch));
    const encoder = new TextEncoder();
    for (let batch = 0; batch < totalBatches; batch++) {
      const items = plan.slice(batch * groupsPerBatch, (batch + 1) * groupsPerBatch);
      const bytes = encoder.encode(JSON.stringify(convexToJson(items)));
      for (let offset = 0; offset < bytes.length; offset += bytesPerPart) {
        await db.insert("legacyRehearsalParts", { runId, batch, part: offset / bytesPerPart,
          contents: bytes.slice(offset, offset + bytesPerPart).buffer });
      }
    }
    await db.patch("importRuns", runId, { counts: [...counts.values()], errors: archive.diagnostics });
    await db.insert("legacyRehearsals", {
      ownerId, sourceWorkspaceId: source._id, operationId: operationId.toLowerCase(), destinationId,
      workspacePublicId, runId, runPublicId, manifestHash: archive.archiveHash, reportHash: archive.reportHash,
      timezone: archive.timezone, needsReview: archive.needsReview, complete: false, totalBatches, completedBatches: 0,
      issueCounts: Array.from(issues, ([code, total]) => ({ code, total })),
    });
    return { target: { kind: "workspace", id: destinationId }, targetPublicId: workspacePublicId, revision: 1 };
  });
  return progress(await loadJob(db, source._id, ownerId, operationId));
}

export async function continueLegacyRehearsal(db: Writer, sourceId: Id<"workspaces">, ownerId: Id<"users">,
  operationId: string, expectedBatch: number) {
  const job = await loadJob(db, sourceId, ownerId, operationId);
  if (!Number.isSafeInteger(expectedBatch) || expectedBatch < 0 || expectedBatch > job.completedBatches) {
    legacyError("LEGACY_IMPORT_CHECKPOINT");
  }
  if (job.complete || expectedBatch < job.completedBatches) return progress(job);
  const run = await db.get("importRuns", job.runId);
  if (!run || run.workspaceId !== job.destinationId || run.state !== "running" ||
      run.checkpoint?.nextBatch !== expectedBatch) legacyError("LEGACY_IMPORT_CHECKPOINT");
  const parts = await db.query("legacyRehearsalParts").withIndex("by_run_batch_part",
    q => q.eq("runId", job.runId).eq("batch", expectedBatch)).collect();
  if (!parts.length || parts.some((part, i) => part.part !== i)) legacyError("LEGACY_IMPORT_CHECKPOINT");
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.contents.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(new Uint8Array(part.contents), offset);
    offset += part.contents.byteLength;
  }
  // Only beginLegacyRehearsal writes these validated, app-private plan parts.
  const items = jsonToConvex(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))) as Planned[];
  const counts = new Map(run.counts.map(count => [count.sourceTable, count]));
  const issues = new Map(job.issueCounts.map(({ code, total }) => [code, total]));
  await materializeLegacyBatch(db, run.workspaceId, run._id, run.createdAt, job.timezone, job.reportHash, items, counts, issues);
  for (const part of parts) await db.delete("legacyRehearsalParts", part._id);
  const completedBatches = expectedBatch + 1;
  const complete = completedBatches === job.totalBatches;
  if (complete) {
    const destination = { _id: job.destinationId, publicId: job.workspacePublicId };
    await runOperation(db, { workspace: destination, actor: { kind: "user", userId: ownerId }, origin: "import",
      action: "legacy_import.apply", operationId, input: { archiveHash: job.manifestHash, timezone: job.timezone },
    }, async ({ now }) => {
      await finishLegacyRun(db, run._id, ownerId, now, { needsReview: job.needsReview, diagnostics: run.errors,
        reportHash: job.reportHash }, counts, issues, completedBatches);
      await db.insert("memberships", { workspaceId: destination._id, userId: ownerId, role: "owner",
        publicId: crypto.randomUUID(), createdAt: now, updatedAt: now, revision: 1 });
      return { target: { kind: "import_run", id: run._id }, targetPublicId: job.runPublicId, revision: 1 };
    });
  } else {
    await db.patch("importRuns", run._id, { counts: [...counts.values()], updatedAt: Date.now(),
      checkpoint: { phase: "materialize", nextBatch: completedBatches } });
  }
  await db.patch("legacyRehearsals", job._id, { completedBatches, complete,
    issueCounts: complete ? [] : Array.from(issues, ([code, total]) => ({ code, total })) });
  return { ...progress(job), completedBatches, complete };
}

const legacyTargetKinds = {
  lane: "lanes", task: "tasks", task_step: "steps", reminder: "reminders", capture: "captures", day_note: "dayNotes",
} as const satisfies Partial<Record<NonNullable<Doc<"importMappings">["destination"]>["kind"], LegacyKind>>;

async function removeStagedMapping(db: Writer, job: Job, mapping: Doc<"importMappings">) {
  if (mapping.selectedRunId !== job.runId || mapping.revision !== 1 || !mapping.candidates.length ||
      mapping.candidates.some(candidate => candidate.runId !== job.runId || candidate.payloadStorageId !== undefined)) {
    legacyError("LEGACY_IMPORT_CHECKPOINT");
  }
  const target = mapping.destination;
  if (mapping.state === "imported") {
    if (!target || !(target.kind === "lane" || target.kind === "task" || target.kind === "task_step" ||
        target.kind === "reminder" || target.kind === "capture" || target.kind === "day_note")) legacyError("LEGACY_IMPORT_CHECKPOINT");
    const kind = legacyTargetKinds[target.kind];
    if (sourceTables[kind] !== mapping.sourceTable || mapping.destinationPublicId !== await expectedPublicId(kind, mapping.legacyId)) {
      legacyError("LEGACY_IMPORT_CHECKPOINT");
    }
    const table = kind === "steps" ? "taskSteps" : kind;
    const row = await db.get(table, target.id);
    if (!row || row.workspaceId !== job.destinationId || row.publicId !== mapping.destinationPublicId || row.revision !== 1) {
      legacyError("LEGACY_IMPORT_CHECKPOINT");
    }
    const matches = await db.query("importMappings").withIndex("by_workspace_source_legacy_id", q =>
      q.eq("workspaceId", job.destinationId).eq("sourceTable", mapping.sourceTable).eq("legacyId", mapping.legacyId)).take(2);
    if (matches.length !== 1) legacyError("LEGACY_IMPORT_CHECKPOINT");
    await db.delete(table, row._id);
  } else if (target || mapping.destinationPublicId !== undefined || mapping.state === "pending") {
    legacyError("LEGACY_IMPORT_CHECKPOINT");
  }
  await db.delete("importMappings", mapping._id);
}

export async function discardLegacyRehearsal(db: Writer, source: Doc<"workspaces">, ownerId: Id<"users">,
  operationId: string, expectedBatch: number, expectedCleanupStep: number) {
  if (!Number.isSafeInteger(expectedBatch) || expectedBatch < 0 ||
      !Number.isSafeInteger(expectedCleanupStep) || expectedCleanupStep < 0) legacyError("LEGACY_IMPORT_CHECKPOINT");
  const receipt = await stagingReceipt(db, source._id, ownerId, operationId);
  if (!receipt) legacyError("LEGACY_IMPORT_WORKSPACE");
  const terminal = receipt.discardedRehearsal;
  if (terminal) {
    if (expectedBatch !== terminal.completedBatches || expectedCleanupStep > terminal.cleanupStep) legacyError("LEGACY_IMPORT_CHECKPOINT");
    return { discarded: true, cleanupStep: terminal.cleanupStep };
  }
  const job = await loadJob(db, source._id, ownerId, operationId, true);
  if (job.complete || job.destinationId === source._id || receipt.result.target?.kind !== "workspace" ||
      receipt.result.target.id !== job.destinationId || receipt.result.targetPublicId !== job.workspacePublicId ||
      await db.query("memberships").withIndex("by_workspace_user", q => q.eq("workspaceId", job.destinationId)).first()) {
    legacyError("LEGACY_IMPORT_WORKSPACE");
  }
  const runs = await db.query("importRuns").withIndex("by_workspace_created_at", q => q.eq("workspaceId", job.destinationId)).take(2);
  const run = runs[0];
  if (runs.length !== 1 || run._id !== job.runId || run.publicId !== job.runPublicId || run.format !== "legacy_sqlite" ||
      run.state !== "running" || run.archiveHash !== job.manifestHash || run.destinationTimezone !== job.timezone ||
      run.checkpoint?.phase !== "materialize" || run.checkpoint.nextBatch !== job.completedBatches ||
      job.completedBatches >= job.totalBatches) legacyError("LEGACY_IMPORT_CHECKPOINT");
  const currentStep = job.cleanupStep ?? 0;
  if (expectedBatch !== job.completedBatches || expectedCleanupStep > currentStep) legacyError("LEGACY_IMPORT_CHECKPOINT");
  if (expectedCleanupStep < currentStep) return { discarded: false, cleanupStep: currentStep };

  // One small range per request keeps deletes and staged byte reads bounded. The
  // progress update contends with both import publication and concurrent retries.
  const mappingLimit = 64;
  const partLimit = 4;
  const mappings = await db.query("importMappings").withIndex("by_workspace_public_id",
    q => q.eq("workspaceId", job.destinationId)).take(mappingLimit + 1);
  for (const mapping of mappings.slice(0, mappingLimit)) await removeStagedMapping(db, job, mapping);
  const parts = await db.query("legacyRehearsalParts").withIndex("by_run_batch_part",
    q => q.eq("runId", job.runId)).take(partLimit + 1);
  for (const part of parts.slice(0, partLimit)) await db.delete("legacyRehearsalParts", part._id);
  const cleanupStep = currentStep + 1;
  if (mappings.length > mappingLimit || parts.length > partLimit) {
    await db.patch("legacyRehearsals", job._id, { cleanupStep });
    return { discarded: false, cleanupStep };
  }
  await requireEmptyDestination(db, job.destinationId);
  await db.delete("importRuns", run._id);
  await db.delete("legacyRehearsals", job._id);
  await db.delete("workspaces", job.destinationId);
  // Keep the original owner-scoped operation and audit event. Only the terminal
  // checkpoint is needed to acknowledge a lost final reply after deleting the job.
  await db.patch("operationReceipts", receipt._id, { discardedRehearsal: { completedBatches: job.completedBatches, cleanupStep } });
  await runOperation(db, { workspace: source, actor: { kind: "user", userId: ownerId }, origin: "import",
    action: "legacy_import.discard_rehearsal", operationId: crypto.randomUUID(), input: { stagingOperationId: job.operationId } },
  async () => ({ target: { kind: "workspace", id: job.destinationId }, targetPublicId: job.workspacePublicId, revision: 1 }));
  return { discarded: true, cleanupStep };
}
