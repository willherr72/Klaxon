import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { legacyImportDivergentFixture, legacyImportFixture, legacyImportMalformedCandidateFixture } from "./legacyImportFixture";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const transaction = vi.hoisted(() => ({ failAfterWrites: false, failDiscard: false }));
vi.mock("../convex/model/operations", async importOriginal => {
  const actual = await importOriginal<typeof import("../convex/model/operations")>();
  const runOperation: typeof actual.runOperation = async (db, request, apply) => {
    const result = await actual.runOperation(db, request, apply);
    if ((transaction.failAfterWrites && request.action === "legacy_import.apply") ||
        (transaction.failDiscard && request.action === "legacy_import.discard_rehearsal")) {
      throw new Error("forced failure after domain and ledger writes");
    }
    return result;
  };
  return { ...actual, runOperation };
});

async function backend() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/imports.ts": () => import("../convex/imports"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
    "../convex/steps.ts": () => import("../convex/steps"),
  } });
  const [ownerId, otherId] = await t.run(async ({ db }) =>
    [await db.insert("users", {}), await db.insert("users", {})]);
  const owner = t.withIdentity({ subject: ownerId });
  const other = t.withIdentity({ subject: otherId });
  const personal = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const createArgs = { workspaceId: personal._id, operationId: crypto.randomUUID() };
  const { workspaceId }: { workspaceId: Id<"workspaces"> } =
    await owner.mutation(anyApi.imports.createWorkspace, createArgs);
  const applyArgs = { workspaceId, operationId: crypto.randomUUID(), timezone: "America/Chicago", ...legacyImportFixture };
  return { t, owner, other, otherId, personal, createArgs, applyArgs, workspaceId };
}

async function checksum(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function withArtifact(
  fixture: typeof legacyImportFixture,
  name: "projection" | "report",
  change: (input: ReturnType<typeof JSON.parse>) => void,
) {
  const manifest = JSON.parse(fixture.manifest);
  const input = JSON.parse(fixture[name]);
  change(input);
  const changed = JSON.stringify(input);
  manifest.artifacts[`${name}.json`] = await checksum(changed);
  return { ...fixture, manifest: JSON.stringify(manifest), [name]: changed };
}

test("workspace browsing identifies completed rehearsals only for their current owners", async () => {
  const { t, owner, other, otherId, workspaceId, applyArgs } = await backend();
  const paginationOpts = { numItems: 10, cursor: null };
  const options = { paginationOpts, includeRehearsals: true };
  const list = anyApi.workspaces.list;
  expect((await owner.query(list, options)).page.every((row: object) => !("rehearsal" in row))).toBe(true);
  const run = await owner.mutation(anyApi.imports.apply, applyArgs);
  const rows = (await owner.query(list, options)).page;
  expect(rows.find((row: { _id: string }) => row._id === workspaceId).rehearsal).toEqual({
    manifestHash: run.archiveHash, timezone: run.destinationTimezone, createdAt: run.createdAt, state: run.state,
  });
  await owner.mutation(anyApi.workspaces.setStartupPreference, { workspaceId, expectedRevision: 0, operationId: crypto.randomUUID() });
  expect((await owner.query(list, options)).page.filter((row: { isStartup?: boolean }) => row.isStartup))
    .toMatchObject([{ _id: workspaceId }]);
  expect((await owner.query(list, { paginationOpts })).page.every((row: object) => !("rehearsal" in row))).toBe(true);
  await t.run(({ db }) => db.insert("memberships", { workspaceId, userId: otherId, role: "planner",
    publicId: crypto.randomUUID(), createdAt: 1, updatedAt: 1, revision: 1 }));
  const memberPage = await other.query(list, options);
  expect(memberPage.page).toHaveLength(1);
  expect(memberPage.page[0]).not.toHaveProperty("rehearsal");
  expect(memberPage.page[0]).not.toHaveProperty("isStartup");
  await expect(t.query(list, options)).rejects.toThrow(/UNAUTHENTICATED/);
});

test("imports the CLI's synthetic projection and replays without duplicating destinations or mappings", async () => {
  const { t, owner, applyArgs, createArgs, workspaceId } = await backend();
  expect(await owner.mutation(anyApi.imports.createWorkspace, createArgs)).toMatchObject({ workspaceId });
  await expect(owner.mutation(anyApi.tasks.apply, {
    ...createArgs, command: { kind: "task.create", publicId: "same-operation", title: "Conflicting request" },
  })).rejects.toThrow(/OPERATION_ID_CONFLICT/);
  const run = await owner.mutation(anyApi.imports.apply, applyArgs);
  expect(run).toMatchObject({
    archiveHash: await checksum(applyArgs.manifest), checkpoint: { phase: "complete", nextBatch: 1 }, state: "verified",
    verification: { checks: [
      { code: "artifact_checksums", passed: true }, { code: "report_consistency", passed: true },
      { code: "workspace_reconciliation", passed: true },
    ] },
  });
  expect(await owner.mutation(anyApi.imports.apply, applyArgs)).toEqual(run);
  expect(await owner.mutation(anyApi.imports.apply, { ...applyArgs, operationId: crypto.randomUUID() })).toEqual(run);
  expect(await owner.query(anyApi.imports.get, { workspaceId, publicId: run.publicId })).toEqual(run);
  await expect(owner.mutation(anyApi.imports.apply, { ...applyArgs, operationId: crypto.randomUUID(), timezone: "UTC" }))
    .rejects.toThrow(/LEGACY_IMPORT_ARCHIVE_CONFLICT/);
  expect(run.errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "task_date_intent_unknown" }),
    expect.objectContaining({ code: "device_local_sound" }),
    expect.objectContaining({ code: "preference_not_applied" }),
  ]));

  const task = await t.run(async ({ db }) => {
    const lanes = await db.query("lanes").collect();
    const tasks = await db.query("tasks").collect();
    const done = tasks.find(row => row.status === "done")!;
    expect(lanes).toHaveLength(2);
    expect(tasks).toHaveLength(2);
    expect(lanes.find(row => row._id === done.laneId)?.isDefault).toBe(true);
    expect(done).toMatchObject({ rank: 100.0000000001, deadline: { kind: "instant", at: 1795449600000 } });
    expect(done.completedAt).toBeUndefined();
    expect((await db.query("reminders").collect()).find(row => row.state === "snoozed")).toMatchObject({
      timezone: "America/Chicago", snoozeUntil: 200, recurrence: { kind: "monthly", day: 31 },
      recurrenceBasis: "legacy_utc", source: { kind: "legacy", source: "provider", externalId: "external-attribution" },
    });
    for (const reminder of await db.query("reminders").collect()) expect(reminder.nextTriggerAt).toBeUndefined();
    expect(await db.query("reminderOccurrences").collect()).toEqual([]);
    expect(await db.query("pushSubscriptions").collect()).toEqual([]);
    expect(await db.query("captures").collect()).toEqual([expect.objectContaining({
      body: "capture", source: { kind: "legacy", source: "thoughts" },
    })]);
    expect(await db.query("dayNotes").collect()).toEqual(expect.arrayContaining([
      expect.objectContaining({ localDate: "2024-02-29", body: "" }),
      expect.objectContaining({ localDate: "2026-11-23", body: "mañana 日本語" }),
    ]));
    expect(await db.query("importRuns").collect()).toHaveLength(1);
    expect(await db.query("importMappings").collect()).toHaveLength(13);
    return done;
  });
  const steps = await owner.query(anyApi.steps.list, { workspaceId, taskId: task._id, paginationOpts: { cursor: null, numItems: 5 } });
  expect(steps.page.map((step: { title: string }) => step.title)).toEqual(["earlier step", "committed"]);
});

test("requires an owner and a dedicated workspace before accepting an archive", async () => {
  const { t, owner, other, otherId, personal, applyArgs } = await backend();
  await expect(t.mutation(anyApi.imports.apply, applyArgs)).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(other.mutation(anyApi.imports.apply, applyArgs)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await t.run(({ db }) => db.insert("memberships", {
    workspaceId: applyArgs.workspaceId, userId: otherId, publicId: "planner", role: "planner",
    createdAt: 1, updatedAt: 1, revision: 1,
  }));
  await expect(other.mutation(anyApi.imports.apply, applyArgs)).rejects.toThrow(/FORBIDDEN/);
  await expect(owner.mutation(anyApi.imports.apply, { ...applyArgs, workspaceId: personal._id }))
    .rejects.toThrow(/LEGACY_IMPORT_WORKSPACE/);
  await expect(owner.mutation(anyApi.imports.apply, { ...applyArgs, projection: `${applyArgs.projection} ` }))
    .rejects.toThrow(/LEGACY_IMPORT_CHECKSUM/);
  await expect(owner.mutation(anyApi.imports.apply, { ...applyArgs, report: `${applyArgs.report} ` }))
    .rejects.toThrow(/LEGACY_IMPORT_CHECKSUM/);
  const manifest = JSON.stringify({ ...JSON.parse(applyArgs.manifest), version: 2 });
  await expect(owner.mutation(anyApi.imports.apply, { ...applyArgs, manifest })).rejects.toThrow(/LEGACY_IMPORT_VERSION/);
  await expect(owner.mutation(anyApi.imports.apply, { ...applyArgs, projection: "x".repeat(512 * 1024) }))
    .rejects.toThrow(/LEGACY_IMPORT_LIMIT/);
  await expect(owner.mutation(anyApi.imports.apply, { ...applyArgs, timezone: "Fake/Zone" }))
    .rejects.toThrow(/LEGACY_IMPORT_TIMEZONE/);
  expect(await t.run(({ db }) => db.query("importRuns").collect())).toEqual([]);
});

test("retains the source's unresolved variants and deletions alongside the ordered survivors", async () => {
  const { t, owner, other, applyArgs, workspaceId } = await backend();
  const run = await owner.mutation(anyApi.imports.apply, { ...applyArgs, ...legacyImportDivergentFixture });
  expect(run).toMatchObject({ sourceOrigin: "alpha+beta", state: "needs_reconciliation" });
  expect(run.errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "silent_kind_conflict" }),
    expect.objectContaining({ code: "equal_timestamp_conflict" }),
    expect.objectContaining({ code: "tombstone_no_observed_entity" }),
  ]));
  expect(run.counts).toEqual(expect.arrayContaining([
    expect.objectContaining({ sourceTable: "tombstones", extracted: 4, skipped: 3, divergent: 1 }),
  ]));
  const paginationOpts = { cursor: null, numItems: 20 };
  const args = { workspaceId, state: "divergent", paginationOpts };
  await expect(other.query(anyApi.imports.listHolds, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  const { page } = await owner.query(anyApi.imports.listHolds, args);
  expect(page).toEqual(expect.arrayContaining([
    expect.objectContaining({ sourceTable: "reminders", legacyId: "t", candidates: expect.arrayContaining([
      expect.objectContaining({ sourceUpdatedAt: 2 }), expect.objectContaining({ sourceUpdatedAt: 3 }),
    ]) }),
    expect.objectContaining({ sourceTable: "day_notes", legacyId: "2026-11-23" }),
    expect.objectContaining({ sourceTable: "tombstones", legacyId: "untyped" }),
  ]));
  const deleted = await owner.query(anyApi.imports.listHolds, { ...args, state: "deleted" });
  expect(deleted.page).toEqual(expect.arrayContaining([
    expect.objectContaining({ sourceTable: "task_steps", legacyId: "s" }),
    expect.objectContaining({ sourceTable: "reminders", legacyId: "r" }),
  ]));
  await t.run(async ({ db }) => {
    const lane = await db.query("lanes").collect().then(rows => rows.find(row => row.name === "Work")!);
    const tasks = await db.query("tasks").withIndex("by_workspace_lane_rank", q =>
      q.eq("workspaceId", workspaceId).eq("laneId", lane._id)).collect();
    expect(tasks.map(row => [row.title, row.rank])).toEqual([
      ["childless", 99.9999999999], ["ordered", 100], ["newest", 100],
    ]);
    expect(await db.query("reminders").collect()).toEqual([]);
    expect(await db.query("taskSteps").collect()).toEqual([]);
  });
});

const inconsistentArchives = [
  ["missing state totals", legacyImportFixture, "report", report => delete report.outputStates],
  ["incorrect state totals", legacyImportFixture, "report", report => { report.outputStates.tasks.pending = 2; }],
  ["incorrect issue totals", legacyImportFixture, "report", report => { report.issueCounts = {}; }],
  ["incorrect tombstone totals", legacyImportDivergentFixture, "report", report => { report.tombstoneOutcomes = {}; }],
  ["stripped decisions", legacyImportDivergentFixture, "report", report => { report.divergences = []; }],
  ["stripped quarantines and their totals", legacyImportMalformedCandidateFixture, "report", report => {
    report.issues = report.issues.filter((issue: { code: string }) => issue.code !== "invalid_tags");
    delete report.issueCounts.invalid_tags;
  }],
  ["a stripped decision and its quarantine", legacyImportMalformedCandidateFixture, "report", report => {
    report.divergences = report.divergences.filter((item: { legacyId: string }) => item.legacyId !== "r");
    report.issues = report.issues.filter((issue: { code: string }) => issue.code !== "invalid_tags");
    delete report.issueCounts.invalid_tags;
  }],
  ["a losing candidate marked as winner", legacyImportDivergentFixture, "report", report => {
    const decision = report.divergences.find((item: { legacyId: string }) => item.legacyId === "u");
    decision.winnerSha256 = decision.candidates.find((item: { record: { updatedAt: number } }) =>
      item.record.updatedAt === 2).sha256;
  }],
  ["a winner hash whose record was modified", legacyImportDivergentFixture, "report", report => {
    const decision = report.divergences.find((item: { legacyId: string }) => item.legacyId === "u");
    decision.candidates.find((item: { sha256: string }) => item.sha256 === decision.winnerSha256).record.title = "changed";
  }],
  ["a projected survivor that differs from its winner", legacyImportDivergentFixture, "projection", projection => {
    projection.records.tasks.find((item: { legacyId: string }) => item.legacyId === "u").title = "changed";
  }],
  ["a projected identity with contradictory kind and UUID", legacyImportFixture, "projection", projection => {
    projection.records.reminders[0].legacyId = projection.records.tasks[0].legacyId;
  }],
] satisfies [string, typeof legacyImportFixture, "projection" | "report", (input: ReturnType<typeof JSON.parse>) => void][];

test.each(inconsistentArchives)("rejects rechecksummed archives with %s before writing", async (_name, fixture, name, change) => {
  const { t, owner, applyArgs } = await backend();
  const archive = await withArtifact(fixture, name, change);
  await expect(owner.mutation(anyApi.imports.apply, { ...applyArgs, ...archive })).rejects.toThrow(/LEGACY_IMPORT_INVALID/);
  await t.run(async ({ db }) => {
    for (const table of ["lanes", "tasks", "taskSteps", "reminders", "captures", "dayNotes", "importMappings", "importRuns"] as const) {
      expect(await db.query(table).collect()).toEqual([]);
    }
    expect(await db.query("operationReceipts").collect()).toHaveLength(1);
    expect(await db.query("activityEvents").collect()).toHaveLength(1);
  });
});

test("imports a newer valid reminder and attaches the malformed older candidate's issue to its own hash", async () => {
  const { t, owner, applyArgs } = await backend();
  const fixture = legacyImportMalformedCandidateFixture;
  const run = await owner.mutation(anyApi.imports.apply, { ...applyArgs, ...fixture });
  expect(run).toMatchObject({
    state: "needs_reconciliation",
    errors: expect.arrayContaining([expect.objectContaining({ code: "invalid_tags" })]),
  });
  const decision = JSON.parse(fixture.report).divergences.find((item: { legacyId: string }) => item.legacyId === "r");
  const malformed = decision.candidates.find((candidate: { rowSha256?: string }) => candidate.rowSha256);
  await t.run(async ({ db }) => {
    const reminder = await db.query("reminders").unique();
    expect(reminder).toMatchObject({ title: "Newer ☃ 🌍", state: "completed", updatedAt: 3, tags: [] });
    const mappings = await db.query("importMappings").collect();
    const mapping = mappings.find(item => item.sourceTable === "reminders" && item.legacyId === "r");
    expect(mapping).toMatchObject({
      state: "imported",
      destination: { kind: "reminder", id: reminder?._id },
      candidates: [
        { payloadHash: decision.winnerSha256, sourceUpdatedAt: 3, sourceOrder: 0 },
        { payloadHash: malformed.rowSha256, sourceUpdatedAt: 2, issues: [{ code: "invalid_tags" }] },
      ],
    });
    expect(mapping?.candidates[0].issues).toBeUndefined();
    expect((await db.query("tasks").collect()).some(task => task.rank === 1e-7)).toBe(true);
  });
});

test("accepts the CLI's winners removed from the projection because a parent was deleted", async () => {
  const { t, owner, applyArgs } = await backend();
  const fixture = legacyImportMalformedCandidateFixture;
  const run = await owner.mutation(anyApi.imports.apply, { ...applyArgs, ...fixture });
  expect(run.errors).toEqual(expect.arrayContaining([{ code: "unresolved_parent", message: "3" }]));
  const decision = JSON.parse(fixture.report).divergences.find((item: { legacyId: string }) => item.legacyId === "lost");
  const mappings = await t.run(({ db }) => db.query("importMappings").collect());
  expect(mappings).toEqual(expect.arrayContaining([
    expect.objectContaining({ legacyId: "doomed", state: "deleted" }),
    expect.objectContaining({ legacyId: "lost", state: "quarantined", candidates: expect.arrayContaining([
      expect.objectContaining({ payloadHash: decision.winnerSha256, sourceUpdatedAt: 3 }),
    ]) }),
    expect.objectContaining({ legacyId: "stable", state: "quarantined" }),
    expect.objectContaining({ legacyId: "lost-step", state: "quarantined" }),
  ]));
});

test("keeps a destination size hold for a structurally valid projected row", async () => {
  const { t, owner, applyArgs } = await backend();
  const archive = await withArtifact(legacyImportFixture, "projection", projection => {
    projection.records.captures[0].tags = Array.from({ length: 501 }, (_, index) => `tag-${index}`);
  });
  const run = await owner.mutation(anyApi.imports.apply, { ...applyArgs, ...archive });
  expect(run).toMatchObject({
    state: "needs_reconciliation",
    errors: expect.arrayContaining([{ code: "invalid_projected_row", message: "1" }]),
  });
  expect(await t.run(({ db }) => db.query("captures").collect())).toEqual([]);
});

test("rolls back domain rows and ledger after a forced failure and can retry the identical operation", async () => {
  const { t, owner, applyArgs } = await backend();
  transaction.failAfterWrites = true;
  try {
    await expect(owner.mutation(anyApi.imports.apply, applyArgs)).rejects.toThrow(/forced failure/);
  } finally {
    transaction.failAfterWrites = false;
  }
  await t.run(async ({ db }) => {
    for (const table of ["lanes", "tasks", "taskSteps", "reminders", "captures", "dayNotes", "importMappings", "importRuns"] as const) {
      expect(await db.query(table).collect()).toEqual([]);
    }
    expect(await db.query("operationReceipts").collect()).toHaveLength(1);
    expect(await db.query("activityEvents").collect()).toHaveLength(1);
  });
  await expect(owner.mutation(anyApi.imports.apply, applyArgs)).resolves.toMatchObject({ checkpoint: { phase: "complete" } });
});

test("replays an ambiguous rehearsal submission into one isolated workspace with dormant reminders", async () => {
  const { t, owner, personal, applyArgs } = await backend();
  await owner.mutation(anyApi.tasks.apply, {
    workspaceId: personal._id, operationId: crypto.randomUUID(),
    command: { kind: "task.create", publicId: "source-task", title: "Keep working here" },
  });
  const sourceRows = () => t.run(({ db }) => Promise.all((["lanes", "tasks", "taskSteps", "reminders", "captures",
    "dayNotes", "importRuns", "importMappings"] as const).map(table => db.query(table).withIndex("by_workspace_public_id",
    q => q.eq("workspaceId", personal._id)).collect())));
  const before = await sourceRows();
  const args = { ...applyArgs, workspaceId: personal._id };
  const result = await owner.mutation(anyApi.imports.rehearse, args);
  expect(result).toEqual({ workspacePublicId: expect.any(String), runPublicId: expect.any(String) });
  const destination = await owner.query(anyApi.workspaces.getOwned, { publicId: result.workspacePublicId });
  expect(destination.legacyImport).toBe(true);
  expect(destination._id).not.toBe(personal._id);
  const run = await owner.query(anyApi.imports.get, { workspaceId: destination._id, publicId: result.runPublicId });
  expect(run.state).toBe("verified");
  const snapshot = () => t.run(async ({ db }) => Promise.all((["workspaces", "memberships", "importRuns",
    "importMappings", "tasks", "operationReceipts", "activityEvents"] as const).map(table => db.query(table).collect())));
  const committed = await snapshot();
  expect(await owner.mutation(anyApi.imports.rehearse, args)).toEqual(result);
  for (const changed of [{ timezone: "US/Central" }, { ...legacyImportDivergentFixture }]) {
    await expect(owner.mutation(anyApi.imports.rehearse, { ...args, ...changed })).rejects.toThrow(/OPERATION_ID_CONFLICT/);
  }
  expect(await snapshot()).toEqual(committed);
  expect(await sourceRows()).toEqual(before);
  await t.run(async ({ db }) => {
    expect(await db.query("importRuns").collect()).toHaveLength(1);
    const reminders = await db.query("reminders").collect();
    expect(reminders.length).toBeGreaterThan(0);
    for (const reminder of reminders) {
      expect(reminder.workspaceId).toBe(destination._id);
      expect(reminder.nextTriggerAt).toBeUndefined();
    }
    expect(await db.query("reminderOccurrences").collect()).toEqual([]);
  });
});

test("rolls back the new rehearsal workspace and its import together, then accepts an identical retry", async () => {
  const { t, owner, personal, applyArgs } = await backend();
  const args = { ...applyArgs, workspaceId: personal._id };
  const snapshot = () => t.run(async ({ db }) => Promise.all((["workspaces", "memberships", "lanes", "tasks", "taskSteps",
    "reminders", "captures", "dayNotes", "importRuns", "importMappings", "operationReceipts", "activityEvents"] as const)
    .map(table => db.query(table).collect())));
  const before = await snapshot();
  transaction.failAfterWrites = true;
  try {
    await expect(owner.mutation(anyApi.imports.rehearse, args)).rejects.toThrow(/forced failure/);
  } finally {
    transaction.failAfterWrites = false;
  }
  expect(await snapshot()).toEqual(before);
  await expect(owner.mutation(anyApi.imports.rehearse, args)).resolves.toMatchObject({ runPublicId: expect.any(String) });
});

test("reviews the selected owner's rehearsal and rechecks both workspace memberships on replay", async () => {
  const { t, owner, other, otherId, personal, workspaceId, applyArgs } = await backend();
  const source = { workspaceId: personal._id };
  const args = { ...applyArgs, ...legacyImportDivergentFixture, ...source };
  expect(await owner.query(anyApi.imports.reviewSummary, source)).toBeNull();
  expect(await owner.query(anyApi.imports.reviewSummary, { workspaceId })).toBeNull();
  await expect(t.mutation(anyApi.imports.rehearse, args)).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(other.mutation(anyApi.imports.rehearse, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  const result = await owner.mutation(anyApi.imports.rehearse, args);
  const destination = await owner.query(anyApi.workspaces.getOwned, { publicId: result.workspacePublicId });
  const selected = { workspaceId: destination._id };
  const run = await owner.query(anyApi.imports.get, { ...selected, publicId: result.runPublicId });
  expect(await owner.query(anyApi.imports.reviewSummary, selected)).toEqual({
    publicId: result.runPublicId, state: "needs_reconciliation", destinationTimezone: "America/Chicago",
    counts: run.counts, errors: run.errors, archiveHash: await checksum(args.manifest),
  });
  await expect(t.query(anyApi.imports.reviewSummary, selected)).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(other.query(anyApi.imports.reviewSummary, selected)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await t.run(async ({ db }) => {
    for (const id of [personal._id, destination._id]) await db.insert("memberships", {
      workspaceId: id, userId: otherId, publicId: crypto.randomUUID(), role: "planner",
      createdAt: 1, updatedAt: 1, revision: 1,
    });
    const membership = await db.query("memberships").withIndex("by_workspace_user",
      q => q.eq("workspaceId", destination._id).eq("userId", personal.ownerId)).unique();
    await db.delete("memberships", membership!._id);
  });
  await expect(other.mutation(anyApi.imports.rehearse, args)).rejects.toThrow(/FORBIDDEN/);
  await expect(other.query(anyApi.imports.reviewSummary, selected)).rejects.toThrow(/FORBIDDEN/);
  await expect(owner.mutation(anyApi.imports.rehearse, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(owner.query(anyApi.imports.reviewSummary, selected)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
});
test("a staged rehearsal stays private and resumes only from its authorized checkpoint", async () => {
  const { t, owner, other, personal, workspaceId: unrelated, applyArgs } = await backend();
  const args = { ...applyArgs, ...legacyImportDivergentFixture, workspaceId: personal._id };
  const link = { workspaceId: personal._id, operationId: args.operationId };
  const advance = { ...link, expectedBatch: 0 };
  const browse = { workspaceId: personal._id, paginationOpts: { numItems: 10, cursor: null } };
  const first = await owner.mutation(anyApi.imports.beginRehearsal, args);
  expect(first).toMatchObject({ complete: false, completedBatches: 0, totalBatches: 1 });
  expect(await owner.mutation(anyApi.imports.beginRehearsal, args)).toEqual(first);
  await expect(owner.mutation(anyApi.imports.beginRehearsal, { ...args, timezone: "UTC" })).rejects.toThrow(/OPERATION_ID_CONFLICT/);
  expect((await owner.query(anyApi.imports.pendingRehearsals, browse)).page).toEqual([
    { ...first, operationId: args.operationId, timezone: "America/Chicago", manifestHash: await checksum(args.manifest) },
  ]);
  await expect(owner.query(anyApi.workspaces.getOwned, { publicId: first.workspacePublicId })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  const staging = await t.run(({ db }) => db.query("workspaces").withIndex("by_public_id",
    q => q.eq("publicId", first.workspacePublicId)).unique());
  const choose = { workspaceId: staging!._id, expectedRevision: 0, operationId: crypto.randomUUID() };
  await expect(owner.mutation(anyApi.workspaces.setStartupPreference, choose)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(other.query(anyApi.imports.pendingRehearsals, browse)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(other.mutation(anyApi.imports.continueRehearsal, advance)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(owner.mutation(anyApi.imports.continueRehearsal, { ...advance, workspaceId: unrelated })).rejects.toThrow(/LEGACY_IMPORT_WORKSPACE/);
  await expect(owner.mutation(anyApi.imports.continueRehearsal, { ...advance, expectedBatch: 1 })).rejects.toThrow(/LEGACY_IMPORT_CHECKPOINT/);
  transaction.failAfterWrites = true;
  try {
    await expect(owner.mutation(anyApi.imports.continueRehearsal, advance)).rejects.toThrow(/forced failure/);
  } finally {
    transaction.failAfterWrites = false;
  }
  expect(await t.run(({ db }) => db.query("importMappings").collect())).toEqual([]);
  const done = await owner.mutation(anyApi.imports.continueRehearsal, advance);
  expect(done).toEqual({ ...first, completedBatches: 1, complete: true });
  expect(await owner.mutation(anyApi.imports.continueRehearsal, advance)).toEqual(done);
  expect(await owner.mutation(anyApi.imports.beginRehearsal, args)).toEqual(done);
  expect((await owner.query(anyApi.imports.pendingRehearsals, browse)).page).toEqual([]);
  const dest = await owner.query(anyApi.workspaces.getOwned, { publicId: first.workspacePublicId });
  const summary = await owner.query(anyApi.imports.reviewSummary, { workspaceId: dest._id });
  const ordinary = await owner.mutation(anyApi.imports.apply, { ...args, workspaceId: unrelated });
  expect(summary).toMatchObject({ state: ordinary.state, counts: ordinary.counts, errors: ordinary.errors });
  expect(summary.state).toBe("needs_reconciliation");
  expect(await owner.mutation(anyApi.workspaces.setStartupPreference, choose)).toEqual({
    revision: 1, isStartup: true, isPersonal: false,
  });
  expect(await t.run(({ db }) => db.query("reminderOccurrences").collect())).toEqual([]);
  await t.run(async ({ db }) => {
    const membership = await db.query("memberships").withIndex("by_workspace_user",
      q => q.eq("workspaceId", dest._id).eq("userId", personal.ownerId)).unique();
    await db.delete("memberships", membership!._id);
  });
  await expect(owner.mutation(anyApi.imports.continueRehearsal, advance)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(owner.mutation(anyApi.imports.beginRehearsal, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
});

test("batched staging spans storage documents for a long UTF-8 row and preserves it after publication", async () => {
  const { t, owner, personal, applyArgs } = await backend();
  const body = "Fixture🗓".repeat(88000);
  const fixture = await withArtifact(legacyImportFixture, "projection", projection => {
    projection.records.captures[0].body = body;
  });
  const args = { ...applyArgs, ...fixture, workspaceId: personal._id };
  const finish = { workspaceId: personal._id, operationId: args.operationId, expectedBatch: 0 };
  await expect(owner.mutation(anyApi.imports.rehearse, args)).rejects.toThrow(/LEGACY_IMPORT_LIMIT/);
  const extra = " ".repeat(1024 * 1024 - new TextEncoder().encode(fixture.projection + fixture.report + fixture.manifest).length);
  await expect(owner.mutation(anyApi.imports.beginRehearsal, { ...args, manifest: fixture.manifest + extra + " " }))
    .rejects.toThrow(/LEGACY_IMPORT_LIMIT/);
  expect(await t.run(({ db }) => db.query("legacyRehearsals").collect())).toEqual([]);
  const staged = await owner.mutation(anyApi.imports.beginRehearsal, { ...args, manifest: fixture.manifest + extra });
  const sizes = await t.run(async ({ db }) =>
    (await db.query("legacyRehearsalParts").collect()).map(part => part.contents.byteLength));
  expect(sizes.length).toBeGreaterThan(1);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(256 * 1024);
  await owner.mutation(anyApi.imports.continueRehearsal, finish);
  const dest = await owner.query(anyApi.workspaces.getOwned, { publicId: staged.workspacePublicId });
  const saved = await t.run(({ db }) => db.query("captures").withIndex("by_workspace_public_id",
    q => q.eq("workspaceId", dest._id)).unique());
  expect(saved?.body === body).toBe(true);
  expect(await t.run(({ db }) => db.query("legacyRehearsalParts").collect())).toEqual([]);
});

async function twoBatchArchive() {
  const manifest = JSON.parse(legacyImportFixture.manifest);
  const projection = JSON.parse(legacyImportFixture.projection);
  const report = JSON.parse(legacyImportFixture.report);
  const missing = 203;
  projection.tombstones = Array.from({ length: missing }, (_, i) => ({
    legacyId: "absent-" + i, deletedAt: 2, observedKinds: [], outcome: "no_observed_entity", observations: { alpha: 2 }, invalidOrigins: [],
  }));
  manifest.sources.alpha.counts.tombstones = missing;
  report.tombstoneOutcomes.no_observed_entity = missing;
  const archive = { projection: JSON.stringify(projection), report: JSON.stringify(report) };
  manifest.artifacts = { "projection.json": await checksum(archive.projection), "report.json": await checksum(archive.report) };
  return { ...archive, manifest: JSON.stringify(manifest) };
}

test("reconciliation resumes across two transactions without repeating a committed batch", async () => {
  const { t, owner, personal, applyArgs } = await backend();
  const args = { ...applyArgs, workspaceId: personal._id, ...await twoBatchArchive() };
  const next = (expectedBatch: number) => owner.mutation(anyApi.imports.continueRehearsal,
    { workspaceId: personal._id, operationId: args.operationId, expectedBatch });
  const first = await owner.mutation(anyApi.imports.beginRehearsal, args);
  expect(first.totalBatches).toBe(2);
  const middle = await next(0);
  expect(middle).toEqual({ ...first, completedBatches: 1 });
  const rows = () => t.run(({ db }) => db.query("importMappings").collect());
  const committed = await rows();
  expect(committed).toHaveLength(200);
  expect(await next(0)).toEqual(middle);
  expect(await owner.mutation(anyApi.imports.beginRehearsal, args)).toEqual(middle);
  expect(await rows()).toEqual(committed);
  const membership = await t.run(({ db }) => db.query("memberships").withIndex("by_workspace_user",
    q => q.eq("workspaceId", personal._id).eq("userId", personal.ownerId)).unique());
  await t.run(({ db }) => db.patch("memberships", membership!._id, { role: "reader" }));
  await expect(next(1)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(owner.query(anyApi.workspaces.getOwned, { publicId: first.workspacePublicId })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await t.run(({ db }) => db.patch("memberships", membership!._id, { role: "owner" }));
  transaction.failAfterWrites = true;
  try {
    await expect(next(1)).rejects.toThrow(/forced failure/);
  } finally {
    transaction.failAfterWrites = false;
  }
  expect(await rows()).toEqual(committed);
  const done = await next(1);
  expect(done).toEqual({ ...first, complete: true, completedBatches: 2 });
  expect(await next(0)).toEqual(done);
  const dest = await owner.query(anyApi.workspaces.getOwned, { publicId: done.workspacePublicId });
  const summary = await owner.query(anyApi.imports.reviewSummary, { workspaceId: dest._id });
  expect(summary.counts).toContainEqual({ sourceTable: "tombstones", extracted: 203, rejected: 0, divergent: 203, skipped: 0, imported: 0 });
  expect(summary.state).toBe("needs_reconciliation");
  expect(await rows()).toHaveLength(13 + 203);
});

test("discard fences staging, survives replay, and only removes the selected private destination", async () => {
  const { t, owner, other, personal, applyArgs, workspaceId } = await backend();
  const args = { ...applyArgs, ...await twoBatchArchive(), workspaceId: personal._id };
  const key = { workspaceId: personal._id, operationId: args.operationId };
  const browse = { workspaceId: personal._id, paginationOpts: { numItems: 10, cursor: null } };
  const discard = (expectedBatch: number, expectedCleanupStep: number) =>
    owner.mutation(anyApi.imports.discardRehearsal, { ...key, expectedBatch, expectedCleanupStep });
  await owner.mutation(anyApi.imports.apply, applyArgs);
  const untouched = () => t.run(async ({ db }) => ({
    workspace: await db.get("workspaces", workspaceId),
    mappings: await db.query("importMappings").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId)).collect(),
    tasks: await db.query("tasks").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId)).collect(),
  }));
  const published = await untouched();
  const second = { ...args, operationId: crypto.randomUUID() };
  const active = await owner.mutation(anyApi.imports.beginRehearsal, second);
  await owner.mutation(anyApi.imports.beginRehearsal, args);
  await owner.mutation(anyApi.imports.continueRehearsal, { ...key, expectedBatch: 0 });
  const job = await t.run(({ db }) => db.query("legacyRehearsals").withIndex("by_source_owner_operation", q =>
    q.eq("sourceWorkspaceId", personal._id).eq("ownerId", personal.ownerId).eq("operationId", key.operationId)).unique());
  const mappings = () => t.run(({ db }) => db.query("importMappings").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", job!.destinationId)).collect());
  expect(await mappings()).toHaveLength(200);
  await expect(discard(0, 0)).rejects.toThrow(/LEGACY_IMPORT_CHECKPOINT/);
  await expect(discard(1, 1)).rejects.toThrow(/LEGACY_IMPORT_CHECKPOINT/);
  await expect(other.mutation(anyApi.imports.discardRehearsal, { ...key, expectedBatch: 1, expectedCleanupStep: 0 }))
    .rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(owner.mutation(anyApi.imports.discardRehearsal, { ...key, workspaceId, expectedBatch: 1, expectedCleanupStep: 0 }))
    .rejects.toThrow(/LEGACY_IMPORT_WORKSPACE/);
  const firstPair = await Promise.all([discard(1, 0), discard(1, 0)]);
  expect(firstPair).toEqual([{ discarded: false, cleanupStep: 1 }, { discarded: false, cleanupStep: 1 }]);
  const remaining = await mappings();
  expect(remaining.length).toBeGreaterThan(1);
  expect(remaining.length).toBeLessThan(200);
  expect((await owner.query(anyApi.imports.pendingRehearsals, browse)).page)
    .toContainEqual(expect.objectContaining({ operationId: key.operationId, cleanupStep: 1 }));
  await expect(owner.mutation(anyApi.imports.beginRehearsal, args)).rejects.toThrow(/LEGACY_IMPORT_DISCARDED/);
  await expect(owner.mutation(anyApi.imports.continueRehearsal, { ...key, expectedBatch: 1 })).rejects.toThrow(/LEGACY_IMPORT_DISCARDED/);

  // A later broken mapping must roll back previously removed rows in the same cleanup transaction.
  const bad = remaining[1];
  await t.run(({ db }) => db.patch("importMappings", bad._id, { selectedRunId: undefined }));
  await expect(discard(1, 1)).rejects.toThrow(/LEGACY_IMPORT_CHECKPOINT/);
  expect((await mappings()).map(row => row._id)).toEqual(remaining.map(row => row._id));
  await t.run(({ db }) => db.patch("importMappings", bad._id, { selectedRunId: job!.runId }));
  let reply = firstPair[0];
  while (!reply.discarded && reply.cleanupStep < 20) reply = await discard(1, reply.cleanupStep);
  expect(reply.discarded).toBe(true);
  expect(await discard(1, 0)).toEqual(reply);
  expect(await discard(1, reply.cleanupStep)).toEqual(reply);
  await expect(discard(1, reply.cleanupStep + 1)).rejects.toThrow(/LEGACY_IMPORT_CHECKPOINT/);
  await expect(discard(0, 0)).rejects.toThrow(/LEGACY_IMPORT_CHECKPOINT/);
  await expect(owner.mutation(anyApi.imports.beginRehearsal, args)).rejects.toThrow(/LEGACY_IMPORT_DISCARDED/);
  await expect(owner.mutation(anyApi.imports.continueRehearsal, { ...key, expectedBatch: 0 })).rejects.toThrow(/LEGACY_IMPORT_DISCARDED/);
  expect((await owner.query(anyApi.imports.pendingRehearsals, browse)).page.map((item: { operationId: string }) => item.operationId))
    .toEqual([second.operationId]);
  expect(await owner.mutation(anyApi.imports.beginRehearsal, second)).toEqual(active);
  expect(await untouched()).toEqual(published);
  await t.run(async ({ db }) => {
    expect(await db.get("workspaces", job!.destinationId)).toBeNull();
    expect(await db.get("importRuns", job!.runId)).toBeNull();
    for (const table of ["lanes", "tasks", "taskSteps", "reminders", "captures", "dayNotes", "importMappings"] as const) {
      expect(await db.query(table).withIndex("by_workspace_public_id", q => q.eq("workspaceId", job!.destinationId)).first()).toBeNull();
    }
    expect(await db.query("legacyRehearsalParts").withIndex("by_run_batch_part", q => q.eq("runId", job!.runId)).first()).toBeNull();
    expect((await db.query("activityEvents").collect()).filter(row => row.targetPublicId === job!.workspacePublicId &&
      row.workspaceId === personal._id).map(row => row.action)).toEqual(["legacy_import.begin_rehearsal", "legacy_import.discard_rehearsal"]);
  });
});

test("discard of an unstarted run rolls back final deletion and its audit together on failure", async () => {
  const { t, owner, personal, applyArgs } = await backend();
  const args = { ...applyArgs, workspaceId: personal._id };
  const before = await owner.mutation(anyApi.imports.beginRehearsal, args);
  const discard = () => owner.mutation(anyApi.imports.discardRehearsal, {
    workspaceId: personal._id, operationId: args.operationId, expectedBatch: 0, expectedCleanupStep: 0,
  });
  const snapshot = () => t.run(async ({ db }) => ({
    jobs: await db.query("legacyRehearsals").collect(), parts: await db.query("legacyRehearsalParts").collect(),
    runs: await db.query("importRuns").collect(), destinations: await db.query("workspaces").collect(),
    events: await db.query("activityEvents").collect(), receipts: await db.query("operationReceipts").collect(),
  }));
  const original = await snapshot();
  transaction.failDiscard = true;
  try {
    await expect(discard()).rejects.toThrow(/forced failure/);
  } finally {
    transaction.failDiscard = false;
  }
  expect(await snapshot()).toEqual(original);
  expect(await owner.mutation(anyApi.imports.beginRehearsal, args)).toEqual(before);
  expect(await discard()).toEqual({ discarded: true, cleanupStep: 1 });
  expect(await discard()).toEqual({ discarded: true, cleanupStep: 1 });
});

test("discard refuses a published destination or an unfinished job with an unexpected membership", async () => {
  const { t, owner, personal, applyArgs, otherId } = await backend();
  const args = { ...applyArgs, workspaceId: personal._id };
  const key = { workspaceId: personal._id, operationId: args.operationId, expectedBatch: 0 };
  const discard = (expectedBatch: number) => owner.mutation(anyApi.imports.discardRehearsal, { ...key, expectedBatch, expectedCleanupStep: 0 });
  await owner.mutation(anyApi.imports.beginRehearsal, args);
  const job = await t.run(({ db }) => db.query("legacyRehearsals").unique());
  const membership = await t.run(({ db }) => db.insert("memberships", { publicId: crypto.randomUUID(), userId: otherId,
    workspaceId: job!.destinationId, role: "reader", revision: 1, createdAt: 1, updatedAt: 1 }));
  await expect(discard(0)).rejects.toThrow(/LEGACY_IMPORT_WORKSPACE/);
  await t.run(({ db }) => db.delete("memberships", membership));
  expect(await owner.mutation(anyApi.imports.continueRehearsal, key)).toMatchObject({ complete: true });
  await expect(discard(1)).rejects.toThrow(/LEGACY_IMPORT_WORKSPACE/);
  expect(await owner.query(anyApi.workspaces.getOwned, { publicId: job!.workspacePublicId })).toMatchObject({ _id: job!.destinationId });
});

test("discard rechecks the bound owner, private run, and each record's workspace before deleting", async () => {
  const { t, owner, other, personal, applyArgs, workspaceId, otherId } = await backend();
  await owner.mutation(anyApi.imports.apply, applyArgs);
  const args = { ...applyArgs, ...await twoBatchArchive(), workspaceId: personal._id };
  const key = { workspaceId: personal._id, operationId: args.operationId };
  await owner.mutation(anyApi.imports.beginRehearsal, args);
  await owner.mutation(anyApi.imports.continueRehearsal, { ...key, expectedBatch: 0 });
  const request = { ...key, expectedBatch: 1, expectedCleanupStep: 0 };
  const discard = () => owner.mutation(anyApi.imports.discardRehearsal, request);
  const job = (await t.run(({ db }) => db.query("legacyRehearsals").unique()))!;
  const matchingCapture = (id: Id<"workspaces">) => t.run(({ db }) => db.query("captures")
    .withIndex("by_workspace_public_id", q => q.eq("workspaceId", id)).first());
  const local = (await matchingCapture(job.destinationId))!;
  const foreign = (await matchingCapture(workspaceId))!;
  expect(local.publicId).toBe(foreign.publicId);
  const mapping = (await t.run(async ({ db }) => (await db.query("importMappings").withIndex("by_workspace_public_id",
    q => q.eq("workspaceId", job.destinationId)).collect()).find(row => row.destination?.id === local._id)))!;
  // Sort this imported entry into the first bounded page and point it at the same public ID in another workspace.
  await t.run(({ db }) => db.patch("importMappings", mapping._id, { publicId: "!", destination: { kind: "capture", id: foreign._id } }));
  await expect(discard()).rejects.toThrow(/LEGACY_IMPORT_CHECKPOINT/);
  expect(await matchingCapture(workspaceId)).toEqual(foreign);
  expect(await matchingCapture(job.destinationId)).toEqual(local);
  await t.run(({ db }) => db.patch("importMappings", mapping._id, { destination: mapping.destination }));
  await t.run(({ db }) => db.patch("importRuns", job.runId, { publicId: crypto.randomUUID() }));
  await expect(discard()).rejects.toThrow(/LEGACY_IMPORT_CHECKPOINT/);
  await t.run(({ db }) => db.patch("importRuns", job.runId, { publicId: job.runPublicId }));
  expect(await discard()).toEqual({ discarded: false, cleanupStep: 1 });
  await t.run(async ({ db }) => {
    const original = await db.query("memberships").withIndex("by_workspace_user", q =>
      q.eq("workspaceId", personal._id).eq("userId", personal.ownerId)).unique();
    await db.patch("workspaces", personal._id, { ownerId: otherId });
    await db.patch("memberships", original!._id, { role: "reader" });
    await db.insert("memberships", { workspaceId: personal._id, userId: otherId, role: "owner", publicId: crypto.randomUUID(),
      createdAt: 1, updatedAt: 1, revision: 1 });
  });
  const next = { ...request, expectedCleanupStep: 1 };
  await expect(owner.mutation(anyApi.imports.discardRehearsal, next)).rejects.toThrow(/FORBIDDEN/);
  await expect(other.mutation(anyApi.imports.discardRehearsal, next)).rejects.toThrow(/LEGACY_IMPORT_WORKSPACE/);
  expect(await t.run(({ db }) => db.get("legacyRehearsals", job._id))).toMatchObject({ cleanupStep: 1 });
  expect(await matchingCapture(workspaceId)).toEqual(foreign);
});
