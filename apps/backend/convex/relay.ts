import { ConvexError, v } from "convex/values";
import { makeFunctionReference } from "convex/server";
import { internalMutation, internalQuery, query, type QueryCtx, type MutationCtx } from "./_generated/server";
import type { Id, Doc } from "./_generated/dataModel";
import { agentAuthArgs, authorizeAgent, isAgentTokenHash, type AgentAuth } from "./model/agentCredentials";
import { authorize } from "./model/access";
import { draft, answer, snapshot, eventArgs } from "./model/relayTables";

function ensure(ok: unknown, code = "INVALID_ARGUMENT"): asserts ok {
  if (!ok) throw new ConvexError(code);
}
const line = (s: string) => s.trim() && s.length <= 160 && !/[\x00-\x1f]/.test(s);
const note = (s: string) => s.trim() && s.length <= 4000;
const live = (grant: Doc<"agentCredentials"> | null) =>
  grant &&
  grant.revokedAt === undefined &&
  grant.expiresAt > Date.now() &&
  grant.scopes.includes("tasks:read") &&
  grant.scopes.includes("tasks:write");

// One explicit, operator-installed binding. Neither a normal token nor another app on the
// same workspace can enroll itself. Rotating the device leaves the command history intact.
export const pair = internalMutation({
  args: { credentialId: v.id("agentCredentials"), tokenHash: v.string(), topic: v.string() },
  handler: async ({ db }, args) => {
    const c = await db.get("agentCredentials", args.credentialId);
    ensure(
      c && live(c) && c.oauthPrincipal && isAgentTokenHash(args.tokenHash) && isAgentTokenHash(args.topic),
      "FORBIDDEN",
    );
    await authorize(db, c.workspaceId, c.userId, "manage");
    if (c.relayDeviceId) {
      const d = await db.get("relayDevices", c.relayDeviceId);
      ensure(d && d.credentialId === c._id);
      await db.patch("relayDevices", d._id, { ...args, generation: d.generation + 1, checkedAt: undefined });
    } else {
      const relayDeviceId = await db.insert("relayDevices", { ...args, generation: 1 });
      await db.patch("agentCredentials", c._id, { relayDeviceId });
    }
    return { paired: true };
  },
});
export const disconnect = internalMutation({
  args: { credentialId: v.id("agentCredentials") },
  handler: async ({ db }, { credentialId }) => {
    const c = await db.get("agentCredentials", credentialId);
    if (!c?.relayDeviceId) return;
    const device = c.relayDeviceId;
    await db.patch("agentCredentials", credentialId, { relayDeviceId: undefined });
    await db.delete("relayDevices", device);
    for (const s of await db
      .query("relaySubscriptions")
      .withIndex("by_device", (q) => q.eq("device", device))
      .collect())
      await db.delete("relaySubscriptions", s._id);
  },
});
async function linked(db: QueryCtx["db"], proof: AgentAuth) {
  const { credential, scopes } = await authorizeAgent(db, proof, "tasks:read");
  ensure(credential.relayDeviceId && scopes.includes("tasks:write"), "FORBIDDEN");
  const device = await db.get("relayDevices", credential.relayDeviceId);
  ensure(device?.credentialId === credential._id, "FORBIDDEN");
  return device;
}
async function active(db: QueryCtx["db"], d: Doc<"relayDevices">) {
  const c = await db.get("agentCredentials", d.credentialId);
  ensure(c && live(c) && c.relayDeviceId === d._id, "FORBIDDEN");
  await authorize(db, c.workspaceId, c.userId, "manage");
}
const byId = (db: QueryCtx["db"], device: Id<"relayDevices">, id: string) =>
  db
    .query("relayItems")
    .withIndex("by_relay_id", (q) => q.eq("device", device).eq("publicId", id))
    .unique();

function summary(row: Doc<"relayItems">) {
  const { publicId: id, request, pending, receipt, snapshot: s } = row;
  const { project, title, revision, priority } = request;
  return {
    id,
    project,
    title,
    revision,
    priority: priority ?? 2,
    state: s?.state ?? "queued",
    version: s?.version ?? 0,
    updated: s?.updated ?? null,
    question: s?.question ?? null,
    delivery: pending ? "queued" : (receipt ?? "received"),
  };
}
export const read = internalQuery({
  args: {
    ...agentAuthArgs,
    id: v.optional(v.string()),
    project: v.optional(v.string()),
    revision: v.optional(v.string()),
  },
  handler: async ({ db }, args) => {
    const d = await linked(db, args);
    if (args.project !== undefined) {
      const { project, revision } = args;
      ensure(line(project) && revision && line(revision));
      const items = await db
        .query("relayItems")
        .withIndex("by_memory", (q) =>
          q
            .eq("device", d._id)
            .eq("request.project", project)
            .eq("request.revision", revision)
            .eq("snapshot.state", "accepted"),
        )
        .order("desc")
        .take(8);
      return {
        project,
        revision,
        decisions: items
          .flatMap((row) => (row.snapshot?.decisions ?? []).map((text) => ({ id: row.publicId, text })))
          .slice(0, 8),
      };
    }
    if (args.id !== undefined) {
      const row = await byId(db, d._id, args.id);
      ensure(row, "NOT_FOUND");
      return {
        ...summary(row),
        brief: row.request.brief,
        report: row.snapshot?.report ?? null,
        decisions: row.snapshot?.decisions ?? [],
      };
    }
    const rows = await db
      .query("relayItems")
      .withIndex("by_changed", (q) => q.eq("device", d._id))
      .order("desc")
      .take(41);
    const sub = await db
      .query("relaySubscriptions")
      .withIndex("by_device", (q) => q.eq("device", d._id))
      .take(8);
    return {
      checkedAt: d.checkedAt ?? null,
      lastPing: d.lastPing ?? null,
      acknowledged: d.pong ?? null,
      events: sub.some((s) => s.expires > Date.now()),
      items: rows.slice(0, 40).map(summary),
      more: rows.length > 40,
    };
  },
});
async function wake(ctx: MutationCtx, d: Doc<"relayDevices">, ping?: string) {
  await ctx.db.patch("relayDevices", d._id, {
    generation: d.generation + 1,
    lastContact: Date.now(),
    ...(ping ? { lastPing: ping } : {}),
  });
}
export const command = internalMutation({
  args: { ...agentAuthArgs, command: v.union(draft, answer, v.literal("ping")) },
  handler: async (ctx, args) => {
    const { db } = ctx,
      d = await linked(db, args),
      device = d._id,
      c = args.command;
    if (c === "ping") {
      const ping = crypto.randomUUID();
      await wake(ctx, d, ping);
      return { ping, delivery: "queued" };
    }
    if ("key" in c) {
      ensure(
        [c.key, c.title, c.project, c.revision].every(line) &&
          note(c.brief) &&
          (c.question === undefined || note(c.question)) &&
          [1, 2, 3].includes(c.priority ?? 2),
      );
      const previous = await db
        .query("relayItems")
        .withIndex("by_key", (q) => q.eq("device", device).eq("key", c.key))
        .unique();
      if (previous) {
        ensure(
          (Object.keys(draft.fields) as (keyof typeof c)[]).every((k) => previous.request[k] === c[k]),
          "OPERATION_ID_CONFLICT",
        );
        return summary(previous);
      }
      const pending = await db
        .query("relayItems")
        .withIndex("by_pending", (q) => q.eq("device", device).eq("pending", true))
        .take(40);
      ensure(pending.length < 40, "AGENT_RATE_LIMITED");
      const id = await db.insert("relayItems", {
        device,
        publicId: crypto.randomUUID(),
        key: c.key,
        request: c,
        pending: true,
        changedAt: Date.now(),
      });
      await wake(ctx, d);
      return summary((await db.get("relayItems", id))!);
    }
    const r = await byId(db, device, c.id);
    ensure(r && note(c.answer), "NOT_FOUND");
    if (r.reply?.questionId === c.questionId && r.reply.answer === c.answer && r.reply.version === c.version)
      return summary(r);
    ensure(
      !r.pending &&
        r.snapshot?.state === "question" &&
        r.snapshot.question?.id === c.questionId &&
        r.snapshot.version === c.version,
      "REVISION_CONFLICT",
    );
    await db.patch("relayItems", r._id, { reply: c, pending: true, changedAt: Date.now() });
    await wake(ctx, d);
    return summary({ ...r, pending: true });
  },
});

// The unprivileged WebSocket channel contains a counter only. All content travels via authenticated HTTPS.
export const signal = query({
  args: { topic: v.string() },
  handler: async ({ db }, { topic }) => {
    if (!isAgentTokenHash(topic)) return null;
    const d = await db
      .query("relayDevices")
      .withIndex("by_topic", (q) => q.eq("topic", topic))
      .unique();
    return d?.generation ?? null;
  },
});
export const exchangeBody = v.object({
  hello: v.optional(v.boolean()),
  pong: v.optional(v.string()),
  change: v.optional(
    v.object({
      id: v.string(),
      snapshot,
      receipt: v.optional(v.union(v.literal("received"), v.literal("answered"), v.literal("changed"))),
      replyTo: v.optional(v.object({ questionId: v.string(), version: v.number() })),
    }),
  ),
});
// The command and the snapshot advance independently. A replay can carry
// today's state for yesterday's question, or an exact receipt can arrive
// after a later snapshot. Never use a draft receipt to settle an answer.
function acknowledges(row: Doc<"relayItems">, change: NonNullable<typeof exchangeBody.type.change>) {
  if (!row.pending) return false;
  const { receipt, replyTo, snapshot } = change;
  if (!row.reply) return receipt === "received" && !replyTo;
  if (receipt !== "answered" && receipt !== "changed") return false;
  if (snapshot.version <= row.reply.version) return false;
  if (replyTo) return replyTo.version === row.reply.version && replyTo.questionId === row.reply.questionId;
  // Legacy desktops omit replyTo. Preserve their original version guard.
  return snapshot.version >= (row.snapshot?.version ?? 0);
}

const notify = makeFunctionReference<"action">("relayDelivery:send");
export const exchange = internalMutation({
  args: { tokenHash: v.string(), body: exchangeBody },
  handler: async (ctx, { tokenHash, body }) => {
    const { db } = ctx;
    const d = await db
      .query("relayDevices")
      .withIndex("by_hash", (q) => q.eq("tokenHash", tokenHash))
      .unique();
    ensure(d, "AGENT_UNAUTHORIZED");
    await active(db, d);
    // Use the effective acknowledgment in this response. Reading d.pong again would
    // send the same ping straight back and trigger another HTTP mutation.
    const pong = body.pong && body.pong === d.lastPing ? body.pong : d.pong;
    const now = Date.now();
    if (body.hello || body.change || pong !== d.pong)
      await db.patch("relayDevices", d._id, {
        checkedAt: now,
        ...(pong !== d.pong ? { pong } : {}),
      });
    const subscriptions = await db
      .query("relaySubscriptions")
      .withIndex("by_device", (q) => q.eq("device", d._id))
      .take(8);
    const activeSubscriptions = subscriptions.filter((s) => s.expires > now);
    if (body.change) {
      const { id, snapshot: s, receipt } = body.change;
      const r = await byId(db, d._id, id);
      ensure(r, "NOT_FOUND");
      ensure(
        Number.isSafeInteger(s.version) &&
          s.version > 0 &&
          line(s.state) &&
          line(s.updated) &&
          (s.report?.length ?? 0) <= 15000 &&
          (!s.question || (line(s.question.id) && note(s.question.text))) &&
          (!s.decisions || (s.decisions.length <= 8 && s.decisions.every(note))),
      );
      const changed = s.version > (r.snapshot?.version ?? 0);
      const delivered = acknowledges(r, body.change);
      if (changed || delivered) {
        await db.patch("relayItems", r._id, {
          ...(changed ? { snapshot: s } : {}),
          changedAt: now,
          ...(delivered ? { receipt, pending: false } : {}),
        });
        // Delivery suppresses pending items. Schedule once when the current
        // snapshot can actually be read, including a receipt arriving later.
        const published = changed ? s : r.snapshot!;
        if ((!r.pending || delivered) && ["ready", "attention", "question"].includes(published.state)) {
          for (const sub of activeSubscriptions) {
            await ctx.scheduler.runAfter(0, notify, {
              subscription: sub._id,
              item: r._id,
              version: published.version,
              attempt: 0,
            });
          }
        }
      }
    }
    const r = await db
      .query("relayItems")
      .withIndex("by_pending", (q) => q.eq("device", d._id).eq("pending", true))
      .first();
    return {
      eventsUntil: Math.max(0, ...activeSubscriptions.map((s) => s.expires)),
      ping: d.lastPing !== pong ? d.lastPing : null,
      contact: d.lastContact ?? null,
      ...(r?.reply ? { bindReplies: true } : {}),
      next: r ? { id: r.publicId, ...(r.reply ? { reply: r.reply } : { draft: r.request }) } : null,
    };
  },
});

// Let older ChatGPT tool catalogs establish a harmless round trip on the first project lookup.
export const status = internalMutation({
  args: agentAuthArgs,
  handler: async (ctx, proof) => {
    const d = await linked(ctx.db, proof);
    if (!d.lastPing) await wake(ctx, d, crypto.randomUUID());
    return { paired: true, checkedAt: d.checkedAt ?? null, acknowledged: !!d.pong && d.pong === d.lastPing };
  },
});
export const subscribe = internalMutation({
  args: {
    ...agentAuthArgs,
    subscription: v.string(),
    envelope: v.optional(v.object({ sealed: v.string(), iv: v.string(), expires: v.number() })),
  },
  handler: async ({ db }, args) => {
    const d = await linked(db, args);
    const rows = await db
      .query("relaySubscriptions")
      .withIndex("by_device", (q) => q.eq("device", d._id))
      .take(8);
    const old = rows.find((s) => s.subscription === args.subscription);
    if (old || args.envelope) await db.patch("relayDevices", d._id, { generation: d.generation + 1 });
    if (!args.envelope) {
      if (old) await db.delete("relaySubscriptions", old._id);
      return;
    }
    for (const sub of rows)
      if (sub.expires <= Date.now() && sub !== old) await db.delete("relaySubscriptions", sub._id);
    if (old) await db.patch("relaySubscriptions", old._id, args.envelope);
    else {
      ensure(rows.filter((r) => r.expires > Date.now()).length < 8, "AGENT_RATE_LIMITED");
      await db.insert("relaySubscriptions", { device: d._id, subscription: args.subscription, ...args.envelope });
    }
  },
});
export const delivery = internalQuery({
  args: eventArgs,
  handler: async ({ db }, args) => {
    const sub = await db.get("relaySubscriptions", args.subscription);
    if (!sub || sub.expires <= Date.now()) return null;
    const d = await db.get("relayDevices", sub.device);
    const item = await db.get("relayItems", args.item);
    if (!d || !item || item.device !== sub.device || item.snapshot?.version !== args.version || item.pending)
      return null;
    await active(db, d);
    return {
      sub,
      event: {
        eventId: item.publicId + "-" + args.version,
        name: "relay.attention",
        timestamp: item.snapshot.updated,
        data: { id: item.publicId, state: item.snapshot.state, version: args.version },
      },
    };
  },
});
export const gone = internalMutation({
  args: { id: v.id("relaySubscriptions"), iv: v.string() },
  handler: async ({ db }, args) => {
    const sub = await db.get("relaySubscriptions", args.id);
    if (sub?.iv === args.iv) {
      await db.delete("relaySubscriptions", args.id);
      const d = await db.get("relayDevices", sub.device);
      if (d) await db.patch("relayDevices", d._id, { generation: d.generation + 1 });
    }
  },
});
