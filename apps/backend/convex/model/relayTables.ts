import { defineTable } from "convex/server";
import { v } from "convex/values";

export const draft = v.object({
  key: v.string(),
  project: v.string(),
  title: v.string(),
  revision: v.string(),
  brief: v.string(),
  priority: v.optional(v.number()),
  question: v.optional(v.string()),
});
export const answer = v.object({
  id: v.string(),
  version: v.number(),
  questionId: v.string(),
  answer: v.string(),
});
export const snapshot = v.object({
  version: v.number(),
  state: v.string(),
  updated: v.string(),
  question: v.optional(v.object({ id: v.string(), text: v.string() })),
  report: v.optional(v.string()),
  decisions: v.optional(v.array(v.string())),
});
export const relayTables = {
  relayDevices: defineTable({
    credentialId: v.id("agentCredentials"),
    tokenHash: v.string(),
    topic: v.string(),
    generation: v.number(),
    checkedAt: v.optional(v.number()),
    lastContact: v.optional(v.number()),
    lastPing: v.optional(v.string()),
    pong: v.optional(v.string()),
  })
    .index("by_hash", ["tokenHash"])
    .index("by_topic", ["topic"]),
  relayItems: defineTable({
    device: v.id("relayDevices"),
    key: v.string(),
    publicId: v.string(),
    request: draft,
    pending: v.boolean(),
    changedAt: v.number(),
    snapshot: v.optional(snapshot),
    reply: v.optional(answer),
    receipt: v.optional(v.string()),
  })
    .index("by_key", ["device", "key"])
    .index("by_relay_id", ["device", "publicId"])
    .index("by_pending", ["device", "pending"])
    .index("by_memory", ["device", "request.project", "request.revision", "snapshot.state", "changedAt"])
    .index("by_changed", ["device", "changedAt"]),
  relaySubscriptions: defineTable({
    device: v.id("relayDevices"),
    subscription: v.string(),
    expires: v.number(),
    sealed: v.string(),
    iv: v.string(),
  }).index("by_device", ["device", "subscription"]),
};
export const eventArgs = {
  subscription: v.id("relaySubscriptions"),
  item: v.id("relayItems"),
  version: v.number(),
  attempt: v.number(),
};
