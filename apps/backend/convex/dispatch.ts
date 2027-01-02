import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { mutation, query, type DatabaseReader } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { ownerAutonomy, planningScope } from "./model/autonomy";
import { addLocalDays, localWeekday, zonedClock } from "./model/calendarTime";
import { automaticImportsDeferred } from "./model/integrationCadenceJobs";
import { assignmentCandidates } from "./model/nextUp";
import { runOperation, sha256 } from "./model/operations";
import { addReference, linkByPublicId } from "./model/referenceStore";
import { readTimeline } from "./model/taskTimeline";
import { t3ThreadUrl } from "./model/t3Thread";

const scope = { workspaceId: v.id("workspaces"), projectId: v.id("projects"), url: v.string() };
type Route = { workspaceId: Id<"workspaces">; projectId: Id<"projects">; url: string };

async function select(db: DatabaseReader, userId: Id<"users">, { workspaceId, projectId, url }: Route) {
  const active = await db.query("externalLinks").withIndex("by_workspace_dispatch", q =>
    q.eq("workspaceId", workspaceId).eq("t3Tracking.ownerId", userId).eq("t3Tracking.paused", undefined)
      .eq("t3Tracking.assignment.finished", false)).first();
  if (active) {
    const task = await db.get("tasks", active.taskId);
    return { active: { publicId: active.publicId, revision: active.revision, title: task?.title ?? "Assigned task",
      taskPublicId: task?.publicId, url: active.canonicalUrl, confirmed: !!active.t3Tracking?.assignment?.runKey } };
  }
  if (automaticImportsDeferred()) return { hold: "Automatic updates are paused on this server." };
  if (t3ThreadUrl(url) !== url) return { hold: "Choose a valid T3 thread." };
  const project = await db.get("projects", projectId);
  if (!project || project.workspaceId !== workspaceId || project.archivedAt !== undefined) {
    return { hold: "Choose an active project." };
  }
  const { policy, timezone } = await ownerAutonomy(db, workspaceId);
  if (policy.planApplication === "review") return { hold: "Your autonomy settings require review." };
  const target = { workspaceId, projectId };
  if (!(await planningScope(db, workspaceId, policy, [target]))(target)) {
    return { hold: "This project is outside your autonomy settings." };
  }
  const now = Date.now();
  const clock = zonedClock(timezone);
  const today = clock.date(now);
  const windows = policy.schedule.filter(w => w.weekday === localWeekday(today))
    .map(w => [clock.at(today, w.startMinute), clock.at(today, w.endMinute)]);
  const wakeAt = Math.min(clock.at(addLocalDays(today, 1), 0), ...windows.flat().filter(at => at > now));
  if (policy.schedule.length && !windows.some(([start, end]) => start <= now && now < end)) {
    return { hold: "Outside your scheduled hours.", wakeAt };
  }
  for (const finished of [false, undefined]) {
    if (await db.query("externalLinks").withIndex("by_target_dispatch", q =>
      q.eq("canonicalUrl", url).eq("t3Tracking.assignment.finished", finished).gt("t3Tracking.ownerId", undefined)).first()) {
      return { hold: "Another task is tracking this thread. Choose a dedicated thread." };
    }
  }
  const { ranked, partial } = await assignmentCandidates(db, workspaceId, projectId, policy, today, clock);
  const candidates = await Promise.all(ranked.map(async ({ task, info }) => {
    if (await db.query("externalLinks").withIndex("by_assigned_task", q =>
      q.eq("taskId", task._id).eq("autoAssigned", true)).first()) return null;
    if (await db.query("externalLinks").withIndex("by_workspace_tracker_task", q =>
      q.eq("workspaceId", workspaceId).eq("taskId", task._id).gt("t3Tracking.ownerId", undefined)).first()) return null;
    const skip = (reason: string) => ({ skipped: { publicId: task.publicId, title: task.title, reason } });
    if (task.source && task.source.kind !== "manual" && task.source.kind !== "agent") {
      return skip("Imported and captured tasks need manual assignment.");
    }
    if (task.waitingPerson || task.waitingReason || task.followUpDate) return skip("Check waiting details.");
    if (readTimeline(task).milestone) return skip("Milestones need manual assignment.");
    const description = task.description?.trim();
    if (!description) return skip("Add a description.");
    const steps = await db.query("taskSteps").withIndex("by_workspace_task_completion_rank", q =>
      q.eq("workspaceId", workspaceId).eq("taskId", task._id).eq("completed", false)).take(13);
    const checks = steps.map(s => s.title.trim());
    if (!checks.length || checks.length > 12 || checks.some(s => !s)) return skip("Use 1–12 open steps.");
    const brief = { project: project.name, publicId: task.publicId, title: task.title, priority: task.priority,
      description, reasons: info.reasons, checks };
    if (JSON.stringify(brief).length > 16000) return skip("Shorten this brief to 16,000 characters.");
    return { task, brief };
  }));
  const skipped = candidates.flatMap(c => c && "skipped" in c ? [c.skipped] : []).slice(0, 3);
  const eligible = candidates.flatMap(c => c && "brief" in c ? [c] : []);
  if (!eligible.length) return { eligible: 0, partial, wakeAt, skipped };
  const { task, brief } = eligible[0];
  // Include independent step edits and the destination in the preview token.
  const key = await sha256(new TextEncoder().encode(JSON.stringify([projectId, url, task._id, task.revision, brief])));
  return { next: { ...brief, key }, task, eligible: eligible.length, partial, wakeAt, skipped };
}

export const queue = query({
  // Convex invalidates on data changes. A desktop advances tick once at the
  // next schedule boundary or local midnight, never on a polling interval.
  args: { ...scope, tick: v.number() },
  handler: async (ctx, args) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, args.workspaceId, userId, "manage");
    const { task: _task, ...preview } = await select(ctx.db, userId, args);
    return preview;
  },
});

export const claim = mutation({
  args: { ...scope, key: v.string(), operationId: v.string() },
  handler: async (ctx, args) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, args.workspaceId, userId, "manage");
    // Re-rank inside this write. Contending transactions retry against the
    // winner's occupied slot, even for simultaneous starts on two machines.
    const { next, task } = await select(ctx.db, userId, args);
    if (!next || next.key !== args.key) return null;
    const publicId = crypto.randomUUID();
    const result = await runOperation(ctx.db, {
      workspace, actor: { kind: "user", userId }, origin: "app", action: "link.assign",
      targetPublicId: publicId, operationId: args.operationId, input: { key: args.key },
    }, async ({ db, now }) => {
      const change = await addReference(db, task, { publicId, url: args.url, label: "T3 assignment" }, now, true);
      await db.patch("externalLinks", change.target.id, {
        autoAssigned: true, t3Tracking: { ownerId: userId, assignment: { finished: false } },
      });
      return change;
    });
    return { publicId: result.targetPublicId, brief: next };
  },
});

// A crash before acknowledgement leaves an occupied slot. Only explicit
// handback can release it. A timeout can mean the worker actually started.
export const confirm = mutation({
  args: { workspaceId: v.id("workspaces"), publicId: v.string(), runKey: v.string(), captainQuestions: v.optional(v.literal(true)) },
  handler: async (ctx, { workspaceId, publicId, runKey, captainQuestions }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, workspaceId, userId, "manage");
    const link = await linkByPublicId(ctx.db, workspaceId, publicId);
    const tracking = link?.t3Tracking;
    if (!link || tracking?.ownerId !== userId || tracking.assignment?.finished !== false || !/^[a-f0-9]{64}$/.test(runKey) ||
        (tracking.assignment.runKey && tracking.assignment.runKey !== runKey)) {
      throw new ConvexError({ code: "INVALID_STATE" });
    }
    if (!tracking.assignment.runKey) await ctx.db.patch("externalLinks", link._id, {
      t3Tracking: { ...tracking, assignment: { finished: false, runKey, captainQuestions } }, revision: link.revision + 1, updatedAt: Date.now(),
    });
  },
});
